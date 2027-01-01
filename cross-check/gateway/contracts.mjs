const MODELS = new Map([
  ["gpt", ["gpt-6.2-sol", "gpt-6.1-sol"]],
  ["claude", ["claude-sonnet-5-6", "claude-sonnet-5-5"]],
]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const REQUEST_ID_PATTERN = "^[A-Za-z0-9_-]{16,64}$";
const REQUEST_ID = new RegExp(REQUEST_ID_PATTERN);
const encoder = new TextEncoder();

export const METADATA_TTL_MS = 24 * 60 * 60 * 1000;
export const DB_NOW_MS = "CAST(round(unixepoch('subsec') * 1000) AS INTEGER)";
export const PICKUP_MS = 12_000;
export const MAX_B_EXECUTION_MS = 20 * 60 * 1000;
export const EXECUTION_AND_RETURN_MS = MAX_B_EXECUTION_MS + 15_000;
export const MAX_CLAIM_MS = PICKUP_MS + EXECUTION_AND_RETURN_MS;
export const PROVIDERS = Object.freeze([...MODELS.keys()]);
export const SUPPORTED_MODELS = Object.freeze([...MODELS.values()].flat());
export const REASONING_EFFORTS = Object.freeze(["low", "medium", "high", "xhigh", "max"]);
export const MAX_DRAFT_BYTES = 16_384;
export const MAX_RESULT_BYTES = 120 * 1024;

// SQL readers use a shared DB clock with the Job alias j. An overdue Job's
// retention starts at its deadline even if cleanup has not yet stored it.
export const VISIBLE_JOB = `clock.now_ms < coalesce(
    j.metadata_expires_at,
    CASE j.state WHEN 'queued' THEN j.claim_by WHEN 'claimed' THEN j.deadline_at END + ${METADATA_TTL_MS}
)`;

export function modelForProvider(provider) {
  return MODELS.get(provider)?.[0];
}

export function isProviderModel(provider, model) {
  return MODELS.get(provider)?.includes(model) === true;
}

export function isAuthenticatedId(value) {
  return typeof value === "string" && value.length > 0 && value === value.trim() &&
    !/[\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(value);
}

export function isScopedWorker(worker) {
  return isAuthenticatedId(worker?.id) && Array.isArray(worker.ownerIds) && worker.ownerIds.every(isAuthenticatedId);
}

export function isWireUuid(value) {
  return typeof value === "string" && value.length === 36 && UUID.test(value);
}

export function isRequestId(value) {
  return typeof value === "string" && REQUEST_ID.test(value);
}

export function validText(value, maxBytes) {
  return typeof value === "string" && value.length <= maxBytes &&
    !/^[\p{White_Space}\uFEFF\u001c-\u001f]*$/u.test(value) &&
    !/[\uD800-\uDFFF]/u.test(value) && encoder.encode(value).length <= maxBytes;
}
