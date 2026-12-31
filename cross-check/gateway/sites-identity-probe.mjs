import { isAuthenticatedId, isWireUuid } from "./contracts.mjs";

const encoder = new TextEncoder();

export async function observeSitesIdentity(request, env, tool, args) {
  if (tool !== "get_crosscheck_result" || !isWireUuid(env.CROSSCHECK_SITES_PROBE_ID) ||
      args?.test_question_id !== env.CROSSCHECK_SITES_PROBE_ID ||
      !/^\d{13}$/.test(env.CROSSCHECK_SITES_PROBE_EXPIRES_AT) ||
      Date.now() >= Number(env.CROSSCHECK_SITES_PROBE_EXPIRES_AT)) return;

  // A probe records what the hosted Worker received. This does not authenticate
  // the request or make the header eligible to authorize either Chat tool.
  const id = request.headers.get("oai-authenticated-user-id");
  const present = isAuthenticatedId(id) && id.length <= 512 && !id.includes(",");
  const observation = { event: "crosscheck_sites_identity_probe", present };
  if (present) {
    const origin = new URL(request.url).origin;
    const input = encoder.encode(JSON.stringify(["crosscheck-sites-owner-v1", origin, id]));
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
    observation.fingerprint = Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  console.info(JSON.stringify(observation));
}
