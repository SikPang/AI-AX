import { MAX_DRAFT_BYTES, PROVIDERS, REASONING_EFFORTS, SUPPORTED_MODELS } from "./contracts.mjs";
import { emptyResponse, isObject, jsonResponse, readJson } from "./http.mjs";
import { MAX_QUESTION_BYTES, MAX_REGISTRATION_RECEIPT_BYTES } from "./question-cipher.mjs";

const MODERN = "2026-07-28";
const LEGACY = "2025-11-25";
const SUPPORTED_VERSIONS = [MODERN, LEGACY];
const SERVER = { name: "crosscheck-gateway", version: "0.1.0" };
const CAPABILITIES = { tools: {} };
const NO_CACHE = { ttlMs: 0, cacheScope: "private" };
const MAX_MCP_BYTES = 256 * 1024;

const registrationId = {
  type: "string",
  format: "uuid",
  description: "Exact test_question_id from the user's CrossCheck question-registration CLI output.",
};
const crosscheckProperties = {
  test_question_id: registrationId,
  registration_receipt: {
    type: "string",
    minLength: 1,
    maxLength: MAX_REGISTRATION_RECEIPT_BYTES,
    description: "Exact registration_receipt from the same CLI output as test_question_id.",
  },
  question: { type: "string", minLength: 1, maxLength: MAX_QUESTION_BYTES },
  context: { type: "string", const: "" },
  initial_answer: { type: "string", minLength: 1, maxLength: MAX_DRAFT_BYTES },
  provider: { type: "string", enum: PROVIDERS },
  model: { type: "string", enum: SUPPORTED_MODELS },
  reasoning_effort: { type: "string", enum: REASONING_EFFORTS },
  web_search: { type: "boolean" },
};

const TOOLS = [
  {
    name: "crosscheck",
    description: [
      "Wait for the existing B answer after writing your independent answer.",
      "This tool requires prior question registration through the local CrossCheck CLI.",
      "If either test_question_id or registration_receipt is missing or blank, ask the user to paste the full CLI output and do not call this tool. Never invent either value.",
      "Send the exact registration fields, question and model settings from that output, plus empty context and your initial answer.",
      "Verify B's answer and sources independently. On a tool error, label your answer as not cross-checked.",
    ].join(" "),
    inputSchema: {
      type: "object", properties: crosscheckProperties, required: Object.keys(crosscheckProperties),
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "get_crosscheck_result",
    description: "Recover the saved crosscheck result for a registration you own, using its registration ID.",
    inputSchema: {
      type: "object", properties: { test_question_id: registrationId }, required: ["test_question_id"],
      additionalProperties: false,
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
  return {
    ...(modern ? { resultType: "complete" } : {}),
    ...(payload.status === "b_complete" ? {} : { isError: true }),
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
        serverInfo: SERVER, _meta: { "io.modelcontextprotocol/serverInfo": SERVER },
      });
    case "initialize":
      return reply(id, { protocolVersion: LEGACY, capabilities: CAPABILITIES, serverInfo: SERVER });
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
