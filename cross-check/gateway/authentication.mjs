import { isAuthenticatedId, isScopedWorker } from "./contracts.mjs";
import { parseStrictJson } from "./strict-json.mjs";

const encoder = new TextEncoder();
const DEVICE_WORKER_PREFIX = "CROSSCHECK_DEVICE_WORKER_";

function validToken(token) {
  return typeof token === "string" && token.length === 64 && /^[0-9a-f]+$/.test(token);
}

async function matchesToken(presented, expected) {
  if (!validToken(presented) || !validToken(expected)) return false;
  const secret = encoder.encode(expected);
  const key = await crypto.subtle.importKey(
    "raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"],
  );
  const tag = await crypto.subtle.sign("HMAC", key, secret);
  return crypto.subtle.verify("HMAC", key, tag, encoder.encode(presented));
}

function workerCredentials(env) {
  const configured = env.CROSSCHECK_WORKER_CREDENTIALS;
  const existing = configured === undefined ? [] : parseStrictJson(configured);
  if (!Array.isArray(existing)) return null;
  const devices = Object.keys(env).filter((name) => name.startsWith(DEVICE_WORKER_PREFIX))
    .map((name) => parseStrictJson(env[name]));
  const workers = [...existing, ...devices];

  const tokens = new Set([env.CROSSCHECK_REGISTRATION_TOKEN]);
  const ids = new Set();
  for (const worker of workers) {
    if (!isScopedWorker(worker) || !worker.ownerIds.length || !validToken(worker.token) ||
        tokens.has(worker.token) || ids.has(worker.id)) {
      return null;
    }
    tokens.add(worker.token);
    ids.add(worker.id);
  }
  return workers;
}

export async function authenticateRegistration(request, env) {
  const id = env.CROSSCHECK_REGISTRATION_OWNER_ID;
  const presented = request.headers.get("x-crosscheck-registration-token");
  try {
    if (isAuthenticatedId(id) && validToken(presented) && workerCredentials(env) &&
        await matchesToken(presented, env.CROSSCHECK_REGISTRATION_TOKEN)) return id;
  } catch {
    // Invalid configuration or an unavailable verifier denies authentication.
  }
  return null;
}

export async function authenticateWorker(request, env) {
  const presented = request.headers.get("x-crosscheck-worker-token");
  if (!validToken(presented)) return null;
  try {
    for (const { token, id, ownerIds } of workerCredentials(env) ?? []) {
      if (await matchesToken(presented, token)) return { id, ownerIds };
    }
  } catch {
    // Invalid configuration or an unavailable verifier denies authentication.
  }
  return null;
}

export async function authenticateChat(request, env, verifyChatIdentity) {
  try {
    const id = await verifyChatIdentity?.(request, env);
    return isAuthenticatedId(id) ? id : null;
  } catch {
    return null;
  }
}
