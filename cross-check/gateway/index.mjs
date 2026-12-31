import { authenticateChat, authenticateRegistration, authenticateWorker } from "./authentication.mjs";
import { createClaimService } from "./claims.mjs";
import { cleanupExpiredData } from "./cleanup.mjs";
import { createCompletionService } from "./completions.mjs";
import { PROVIDERS } from "./contracts.mjs";
import { emptyResponse, isObject, jsonResponse, readJson } from "./http.mjs";
import { cancelOwnedJob, readWorkerJob } from "./job-state.mjs";
import { handleMcp } from "./mcp.mjs";
import { createRegistrationService } from "./registrations.mjs";
import { createResultService } from "./results.mjs";
import { verifySitesOwner } from "./sites-identity.mjs";
import { validStorageKeys } from "./storage-cipher.mjs";
import { MAX_WAIT_MS, runToolCall } from "./wait-for-result.mjs";

const REGISTRATION_PATH = "/owner/test-questions";
const CANCEL_PATH = "/owner/jobs/cancel";
const STATUS_PATH = "/worker/status";
const CLAIM_PATH = "/worker/claim";
const COMPLETION_PATH = "/worker/complete";
const MCP_PATH = "/mcp";
const POST_ROUTES = new Set([REGISTRATION_PATH, CANCEL_PATH, CLAIM_PATH, COMPLETION_PATH, STATUS_PATH, MCP_PATH]);

// The registration is committed. A failed cleanup must not turn it into a retry.
async function cleanupAfterRegistration(db, ctx) {
  const cleanup = cleanupExpiredData(db).catch(() => {
    console.warn("CrossCheck registration cleanup failed");
  });
  if (typeof ctx?.waitUntil === "function") ctx.waitUntil(cleanup);
  else await cleanup;
}

function toolServices(services, ctx) {
  if (!validStorageKeys(services)) {
    const unavailable = () => ({ status: "queue_unavailable" });
    return { startCrosscheck: unavailable, verifyRegisteredJob: unavailable };
  }
  const { startCrosscheck, verifyRegisteredJob } = createRegistrationService(services);
  return {
    verifyRegisteredJob,
    async startCrosscheck(owner, args) {
      const result = await startCrosscheck(owner, args);
      if (result.status === "registered") await cleanupAfterRegistration(services.db, ctx);
      return result;
    },
  };
}

async function handleOwner(path, request, env, services, ctx) {
  const owner = await authenticateRegistration(request, env);
  if (owner === null) return jsonResponse(401, { status: "unauthorized" });
  // Older clients expect registration alone to leave the queue untouched.
  if (path === REGISTRATION_PATH && request.headers.get("x-crosscheck-registration-version") !== "2") {
    return jsonResponse(409, { status: "registration_version_required" });
  }

  const { body, error } = await readJson(request, path === REGISTRATION_PATH ? 64 * 1024 : 4096);
  if (error) return jsonResponse(error, { status: "invalid_arguments" });
  if (path === CANCEL_PATH) return cancelOwnedJob(services.db, owner, body);
  if (!validStorageKeys(services)) return jsonResponse(503, { status: "queue_unavailable" });
  const result = await createRegistrationService(services).registerQuestion(owner, body);
  if (result.status !== "registered") {
    if (result.status === "queue_full") return jsonResponse(429, result);
    return jsonResponse(result.status === "queue_unavailable" ? 503 : 400, result);
  }

  await cleanupAfterRegistration(services.db, ctx);
  return jsonResponse(201, result);
}

async function handleWorker(path, request, env, services) {
  const worker = await authenticateWorker(request, env);
  if (worker === null) return jsonResponse(401, { status: "unauthorized" });
  if (path === COMPLETION_PATH) return createCompletionService(services).completeJob(worker, request);

  const { body, error } = await readJson(request, 4096);
  if (error) return jsonResponse(error, { status: "invalid_arguments" });
  if (path === STATUS_PATH) return readWorkerJob(services.db, worker, body);
  if (!isObject(body) || Object.keys(body).length !== 0) {
    return jsonResponse(400, { status: "invalid_arguments" });
  }
  const enabled = PROVIDERS.filter((provider) => request.headers.get(`x-crosscheck-${provider}-enabled`) === "1");
  if (enabled.length && !validStorageKeys(services)) return jsonResponse(503, { status: "queue_unavailable" });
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
    async fetch(request, env = {}, ctx) {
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
      if (pathname === REGISTRATION_PATH || pathname === CANCEL_PATH) {
        return handleOwner(pathname, request, env, services, ctx);
      }
      if (pathname !== MCP_PATH) return handleWorker(pathname, request, env, services);
      return handleMcp(request, origins, (name, args) => runToolCall({
        name,
        args,
        verifyOwner: () => authenticateChat(request, env, verifyChatIdentity),
        ...toolServices(services, ctx),
        results: createResultService(services),
        requestSignal: request.signal,
        waitTimeoutMs,
        pollIntervalMs,
      }));
    },
  };
}

// The Sites adapter remains closed until a verified origin and owner are configured.
export default createGateway({ verifyChatIdentity: verifySitesOwner });
