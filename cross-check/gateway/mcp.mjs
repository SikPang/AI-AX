import {
  MAX_DRAFT_BYTES, PROVIDERS, REASONING_EFFORTS, REQUEST_ID_PATTERN, SUPPORTED_MODELS,
} from "./contracts.mjs";
import { emptyResponse, isObject, jsonResponse, readJson } from "./http.mjs";
import { MAX_QUESTION_BYTES, MAX_REGISTRATION_RECEIPT_BYTES } from "./question-cipher.mjs";

const MODERN = "2026-07-28";
const LEGACY = "2025-11-25";
const SUPPORTED_VERSIONS = [MODERN, LEGACY];
const SERVER = { name: "crosscheck-gateway", version: "0.1.0" };
const CAPABILITIES = { tools: {} };
const NO_CACHE = { ttlMs: 0, cacheScope: "private" };
const MAX_MCP_BYTES = 256 * 1024;
const SUCCESS_STATUSES = new Set(["registered", "b_complete"]);
const PENDING_STATUSES = new Set(["queued", "claimed", "mcp_wait_timeout"]);
// Keep the first 512 characters self-contained; ChatGPT may only rely on those.
const INSTRUCTIONS = [
  "CrossCheck compares your answer with an independent one (B). For each question, in one turn:",
  "1) call start_crosscheck with the user's exact question before answering;",
  "2) write your own complete answer; 3) pass it to crosscheck with the returned values;",
  "4) check B's answer and sources, then give your final answer and say whether it was cross-checked.",
  "Never read B's result before your answer is written. Never ask the user for IDs or JSON.",
].join(" ");

const registrationId = {
  type: "string",
  format: "uuid",
  description: "Exact test_question_id returned by start_crosscheck.",
};
const question = { type: "string", minLength: 1, maxLength: MAX_QUESTION_BYTES };
const initialAnswer = {
  type: "string",
  minLength: 1,
  maxLength: MAX_DRAFT_BYTES,
  description: "Your own complete answer, written without seeing B's. At most 16,384 UTF-8 bytes.",
};
const providerOptions = {
  provider: { type: "string", enum: PROVIDERS },
  model: { type: "string", enum: SUPPORTED_MODELS },
  reasoning_effort: { type: "string", enum: REASONING_EFFORTS },
  web_search: { type: "boolean" },
};
const startProperties = {
  request_id: {
    type: "string",
    pattern: REQUEST_ID_PATTERN,
    description: "A new random UUID for each question. Reuse it only to retry this same call.",
  },
  question: {
    ...question,
    description: "The user's question verbatim, without the CrossCheck mention. Do not rewrite or translate it.",
  },
  ...providerOptions,
};
const crosscheckProperties = {
  test_question_id: registrationId,
  registration_receipt: {
    type: "string",
    minLength: 1,
    maxLength: MAX_REGISTRATION_RECEIPT_BYTES,
    description: "Exact registration_receipt returned by start_crosscheck.",
  },
  question: { ...question, description: "The same question string you sent to start_crosscheck." },
  context: { type: "string", const: "" },
  initial_answer: initialAnswer,
  ...providerOptions,
};

const TOOLS = [
  {
    name: "start_crosscheck",
    description: [
      "Start a cross-check. When the user asks a question with CrossCheck, call this first, before answering.",
      "It sends the question to a second model (B) in the background and returns identifiers, not B's answer.",
      "Omit provider, model, reasoning_effort and web_search unless the user asks for a specific setting.",
      "Web search is enabled by default. Pass web_search: false if the user asks to disable it.",
      "Then, in the same turn, write your own answer and pass it to crosscheck with the returned values.",
      "Do not show the identifiers to the user or ask the user for them.",
    ].join(" "),
    inputSchema: {
      type: "object", properties: startProperties, required: ["request_id", "question"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "crosscheck",
    description: [
      "Wait for B's answer. Call only after start_crosscheck and after writing your own independent answer.",
      "Send test_question_id, registration_receipt, provider, model, reasoning_effort and web_search exactly as",
      "start_crosscheck returned them, the same question, an empty context and your answer as initial_answer.",
      "Never invent identifiers; if you have none, call start_crosscheck.",
      "Verify B's answer and sources independently, then answer in the user's language and say whether you kept",
      "or revised your conclusion. If the result has fallback, say why B switched and name the provider that answered.",
      "If waiting ends before B finishes, the Job continues. Use get_crosscheck_result with the original ID and draft.",
      "If it is still pending, tell the user it is running and offer to check the result in this chat.",
      "On a tool error, label your answer as not cross-checked.",
    ].join(" "),
    inputSchema: {
      type: "object", properties: crosscheckProperties, required: Object.keys(crosscheckProperties),
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "get_crosscheck_result",
    description: [
      "Recover the saved result of a cross-check you started, after crosscheck timed out or its response was lost.",
      "Never call it before your own answer is written; send that answer as initial_answer.",
      "If the result is queued or claimed, report that it is still running. Reuse the same ID for later checks.",
      "If a result has fallback, say why B switched and name the provider that answered, if any.",
    ].join(" "),
    inputSchema: {
      type: "object", properties: { test_question_id: registrationId, initial_answer: initialAnswer },
      required: ["test_question_id", "initial_answer"], additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
];

function reply(id, result) {
  return jsonResponse(200, { jsonrpc: "2.0", id, result });
}

function error(id, code, message, status, data) {
  return jsonResponse(status, { jsonrpc: "2.0", id, error: { code, message, data } });
}

function toolResult(payload, modern) {
  const pending = payload.job_id && PENDING_STATUSES.has(payload.status);
  return {
    ...(modern ? { resultType: "complete" } : {}),
    ...(SUCCESS_STATUSES.has(payload.status) || pending ? {} : { isError: true }),
    structuredContent: payload,
    content: [{ type: "text", text: JSON.stringify(payload) }],
  };
}

export async function handleMcp(request, allowedOrigins, callTool) {
  const origin = request.headers.get("origin");
  if (origin !== null && !allowedOrigins.has(origin)) {
    return error(null, -32600, "Origin is not allowed.", 403);
  }

  const { body, error: bodyError } = await readJson(request, MAX_MCP_BYTES);
  if (bodyError === 413) return error(null, -32600, "Request too large.", 413);
  if (bodyError === 415) return error(null, -32600, "Content-Type must be application/json with identity encoding.", 415);
  if (bodyError) return error(null, -32700, "Invalid JSON.", 400);
  if (!isObject(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string" || !body.method) {
    return error(null, -32600, "Invalid JSON-RPC request.", 400);
  }
  const { id, method, params = {} } = body;
  if ((id !== undefined && typeof id !== "string" && !Number.isSafeInteger(id)) || !isObject(params)) {
    return error(null, -32600, "Invalid request ID or parameters.", 400);
  }
  const headerVersion = request.headers.get("mcp-protocol-version");
  const bodyVersion = params._meta?.["io.modelcontextprotocol/protocolVersion"];
  if (bodyVersion !== undefined && typeof bodyVersion !== "string") {
    return error(id ?? null, -32600, "Invalid MCP protocol version.", 400);
  }
  const version = headerVersion ?? bodyVersion;
  const methodHeader = request.headers.get("mcp-method");
  const nameHeader = request.headers.get("mcp-name");
  if ((methodHeader !== null && methodHeader !== method) ||
      (nameHeader !== null && nameHeader !== params.name && method === "tools/call") ||
      (headerVersion !== null && bodyVersion !== undefined && headerVersion !== bodyVersion)) {
    return error(id ?? null, -32020, "MCP routing header does not match the body.", 400);
  }
  if (version !== undefined && !SUPPORTED_VERSIONS.includes(version)) {
    return error(id ?? null, -32022, "Unsupported MCP protocol version.", 400, {
      supported: SUPPORTED_VERSIONS, requested: version,
    });
  }
  // Notifications have no Job side effects, even when labeled tools/call.
  if (id === undefined) return emptyResponse(202);

  const modern = version === MODERN;
  switch (method) {
    case "server/discover":
      return reply(id, {
        resultType: "complete", supportedVersions: [MODERN], capabilities: CAPABILITIES, ...NO_CACHE,
        serverInfo: SERVER, instructions: INSTRUCTIONS, _meta: { "io.modelcontextprotocol/serverInfo": SERVER },
      });
    case "initialize":
      return reply(id, {
        protocolVersion: LEGACY, capabilities: CAPABILITIES, serverInfo: SERVER, instructions: INSTRUCTIONS,
      });
    case "ping":
      return reply(id, {});
    case "tools/list":
      return reply(id, modern ? { resultType: "complete", tools: TOOLS, ...NO_CACHE } : { tools: TOOLS });
    case "tools/call": {
      if (!TOOLS.some((tool) => tool.name === params.name)) {
        return error(id, -32602, "Unknown tool.", modern ? 400 : 200);
      }
      const result = await callTool(params.name, params.arguments);
      return reply(id, toolResult(result, modern));
    }
    default:
      return error(id, -32601, "Method not found.", modern ? 404 : 200);
  }
}
