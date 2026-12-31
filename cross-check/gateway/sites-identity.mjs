import { isAuthenticatedId } from "./contracts.mjs";

const encoder = new TextEncoder();

export async function fingerprintSitesIdentity(request, origin) {
  const id = request.headers.get("oai-authenticated-user-id");
  if (!isAuthenticatedId(id) || id.length > 512 || id.includes(",")) return null;
  const input = encoder.encode(JSON.stringify(["crosscheck-sites-owner-v1", origin, id]));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function verifySitesOwner(request, env) {
  const origin = env.CROSSCHECK_VERIFIED_SITES_ORIGIN;
  const owner = env.CROSSCHECK_REGISTRATION_OWNER_ID;
  if (typeof origin !== "string" || !/^https:\/\/(?:[a-z0-9-]+\.)+chatgpt\.site$/.test(origin) ||
      typeof owner !== "string" || !/^[a-f0-9]{64}$/.test(owner) ||
      request.method !== "POST" || request.headers.has("oai-sites-authorization") ||
      request.headers.has("x-crosscheck-registration-token") ||
      request.headers.has("x-crosscheck-worker-token")) return null;

  const url = new URL(request.url);
  if (url.origin !== origin || url.pathname !== "/mcp") return null;

  // Owner-only Sites MCP ingress provides the Chat identity. Pin the exact
  // observed Site-scoped fingerprint to the same owner used for registration.
  const fingerprint = await fingerprintSitesIdentity(request, origin);
  return fingerprint === owner ? owner : null;
}
