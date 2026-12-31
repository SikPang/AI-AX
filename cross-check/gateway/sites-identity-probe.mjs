import { isAuthenticatedId, isWireUuid } from "./contracts.mjs";
import { importStorageKey, openBytes, sealBytes } from "./storage-cipher.mjs";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const PURPOSE = "crosscheck.sites-probe-receipt";
const MAX_RECEIPT_BYTES = 128;

async function observedFingerprint(request, origin) {
  const id = request.headers.get("oai-authenticated-user-id");
  if (!isAuthenticatedId(id) || id.length > 512 || id.includes(",")) return null;
  const input = encoder.encode(JSON.stringify(["crosscheck-sites-owner-v1", origin, id]));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function probeSitesIdentity(request, env, tool, args) {
  const id = env.CROSSCHECK_SITES_PROBE_ID;
  const expires = env.CROSSCHECK_SITES_PROBE_EXPIRES_AT;
  const value = env.CROSSCHECK_SITES_PROBE_KEY;
  if (tool !== "get_crosscheck_result" || !isWireUuid(id) ||
      args?.test_question_id !== id || Object.keys(args).length !== 1 ||
      !/^\d{13}$/.test(expires) || Date.now() >= Number(expires) ||
      !value || value === env.CROSSCHECK_QUESTION_ENCRYPTION_KEY ||
      value === env.CROSSCHECK_RESULT_ENCRYPTION_KEY) return null;

  // This read-only probe reports an observation. It grants no authorization.
  try {
    const key = await importStorageKey(value);
    const origin = new URL(request.url).origin;
    const fingerprint = await observedFingerprint(request, origin);
    const receipt = await sealBytes(
      key, PURPOSE, [origin, id, expires], encoder.encode(JSON.stringify({ fingerprint })),
    );
    return { status: "identity_probe", identity_probe_receipt: JSON.parse(receipt).join(".") };
  } catch {
    return null;
  }
}

export async function openSitesProbeReceipt(value, origin, id, expires, receipt) {
  if (Date.now() >= Number(expires) || typeof receipt !== "string" || receipt.length > 208) {
    throw new TypeError("Expired or invalid Sites identity probe receipt");
  }
  const key = await importStorageKey(value);
  const envelope = JSON.stringify(receipt.split("."));
  const bytes = await openBytes(key, PURPOSE, [origin, id, expires], envelope, MAX_RECEIPT_BYTES);
  const { fingerprint } = JSON.parse(decoder.decode(bytes));
  if (fingerprint !== null && (typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(fingerprint))) {
    throw new TypeError("Invalid Sites identity probe fingerprint");
  }
  return fingerprint;
}
