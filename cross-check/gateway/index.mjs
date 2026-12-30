import { authenticateChat, authenticateRegistration, authenticateWorker } from "./authentication.mjs";
import { createClaimService } from "./claims.mjs";
import { createCompletionService } from "./completions.mjs";
import { PROVIDERS } from "./contracts.mjs";
import { emptyResponse, isObject, jsonResponse, readJson } from "./http.mjs";
import { handleMcp } from "./mcp.mjs";
import { createRegistrationService } from "./registrations.mjs";
import { createResultService } from "./results.mjs";
import { MAX_WAIT_MS, runToolCall } from "./wait-for-result.mjs";

const REGISTRATION_PATH = "/owner/test-questions";
const CLAIM_PATH = "/worker/claim";
const COMPLETION_PATH = "/worker/complete";
const MCP_PATH = "/mcp";
const POST_ROUTES = new Set([REGISTRATION_PATH, CLAIM_PATH, COMPLETION_PATH, MCP_PATH]);

async function handleRegistration(request, env, services) {
  const owner = await authenticateRegistration(request, env);
  if (owner === null) return jsonResponse(401, { status: "unauthorized" });

  const { body, error } = await readJson(request, 64 * 1024);
  if (error) return jsonResponse(error, { status: "invalid_arguments" });
  const result = await createRegistrationService(services).registerQuestion(owner, body);
  const status = result.status === "registered" ? 201 : result.status === "queue_unavailable" ? 503 : 400;
  return jsonResponse(status, result);
}

async function handleWorker(path, request, env, services) {
  const worker = await authenticateWorker(request, env);
  if (worker === null) return jsonResponse(401, { status: "unauthorized" });
  if (path === COMPLETION_PATH) return createCompletionService(services).completeJob(worker, request);

  const { body, error } = await readJson(request, 4096);
  if (error || !isObject(body) || Object.keys(body).length !== 0) {
    return jsonResponse(error ?? 400, { status: "invalid_arguments" });
  }
  const enabled = PROVIDERS.filter((provider) => request.headers.get(`x-crosscheck-${provider}-enabled`) === "1");
  return createClaimService(services).claimJob(worker, enabled);
}

export function createGateway({
  verifyChatIdentity, allowedMcpOrigins = [], waitTimeoutMs = MAX_WAIT_MS, pollIntervalMs = 4_000,
} = {}) {
  if (!Number.isInteger(waitTimeoutMs) || waitTimeoutMs < 1 || waitTimeoutMs > MAX_WAIT_MS ||
      !Number.isInteger(pollIntervalMs) || pollIntervalMs < 1 || pollIntervalMs > MAX_WAIT_MS) {
    throw new RangeError("Invalid Gateway wait configuration.");
  }
  const origins = new Set(allowedMcpOrigins);

  return {
    async fetch(request, env = {}) {
      const { pathname } = new URL(request.url);
      if (!POST_ROUTES.has(pathname)) return emptyResponse(404);
      if (request.method !== "POST") {
        const headers = { allow: "POST" };
        if (pathname === MCP_PATH) return emptyResponse(405, headers);
        return jsonResponse(405, { status: "method_not_allowed" }, headers);
      }

      const services = {
        db: env.DB,
        questionEncryptionKey: env.CROSSCHECK_QUESTION_ENCRYPTION_KEY,
        resultEncryptionKey: env.CROSSCHECK_RESULT_ENCRYPTION_KEY,
      };
      if (pathname === REGISTRATION_PATH) return handleRegistration(request, env, services);
      if (pathname !== MCP_PATH) return handleWorker(pathname, request, env, services);
      return handleMcp(request, origins, (name, args) => runToolCall({
        name,
        args,
        verifyOwner: () => authenticateChat(request, env, verifyChatIdentity),
        registrations: createRegistrationService(services),
        results: createResultService(services),
        requestSignal: request.signal,
        waitTimeoutMs,
        pollIntervalMs,
      }));
    },
  };
}

// Configure a trusted Chat identity adapter before enabling Chat tools.
export default createGateway();
