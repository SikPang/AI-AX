import { MAX_RESULT_BYTES, PROVIDERS, isWireUuid, modelForProvider, validText } from "./contracts.mjs";
import { readJson } from "./http.mjs";

const MAX_REQUEST_BYTES = 128 * 1024;
const MAX_WEB_CALLS = 16;
const MAX_SOURCES = 24;
const MAX_WORKER_ELAPSED_MS = 150_000;
const UTC_MILLISECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const RECEIPT_FIELDS = [
  "job_id", "execution_id", "kind", "result", "worker_started_at", "worker_finished_at", "worker_elapsed_ms",
];
const METADATA_FIELDS = [
  "provider", "requested_model", "model", "requested_effort", "reported_effort", "web_search",
  "web_calls", "web_evidence", "output_tokens", "provider_elapsed_seconds", "input_fields", "stored", "new_request",
];
const WEB_FIELDS = ["search_performed", "page_fetch_performed", "calls", "calls_truncated", "claim_status"];
const FAILURE_STATUSES = new Set([
  "timeout", "authentication_failed", "usage_limit", "billing_blocked", "model_call_failed",
  "incomplete_response", "unsupported_model", "unsupported_effort", "model_mismatch",
  "reasoning_effort_mismatch", "web_search_failed", "response_too_large", "invalid_job",
]);
const SOURCE_EVIDENCE = new Set(["answer_citation", "search_result", "page_fetch", "find_in_page", "provider_source"]);
const encoder = new TextEncoder();

function hasFields(value, fields) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every((field) => Object.hasOwn(value, field));
}

function validTime(value) {
  return typeof value === "string" && value.length === 24 && UTC_MILLISECONDS.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function boundedString(value, characters) {
  return typeof value === "string" && value.length <= 2 * characters &&
    !/[\uD800-\uDFFF]/u.test(value) && [...value].length <= characters;
}

function validWebUrl(value) {
  if (!boundedString(value, 4096) || /[\p{White_Space}\u0000-\u001f\u007f\\]/u.test(value) ||
      !/^https?:\/\/[^/?#@]+(?:[/?#]|$)/i.test(value)) return false;
  try {
    const parsed = new URL(value);
    return parsed.hostname !== "" && parsed.port !== "0";
  } catch {
    return false;
  }
}

function validSource(source) {
  return hasFields(source, ["url", "title", "evidence"]) && validWebUrl(source.url) &&
    boundedString(source.title, 240) && Array.isArray(source.evidence) && source.evidence.length > 0 &&
    source.evidence.length <= SOURCE_EVIDENCE.size && source.evidence.every((label) => SOURCE_EVIDENCE.has(label));
}

function validCall(call) {
  const fields = call && Object.hasOwn(call, "target_url") ? ["action", "status", "target_url"] : ["action", "status"];
  return hasFields(call, fields) && boundedString(call.action, 64) && boundedString(call.status, 64) &&
    (fields.length === 2 || validWebUrl(call.target_url));
}

function validWebEvidence(evidence, count, enabled) {
  return hasFields(evidence, WEB_FIELDS) && typeof evidence.search_performed === "boolean" &&
    typeof evidence.page_fetch_performed === "boolean" && evidence.claim_status === "not_verified_by_worker" &&
    Array.isArray(evidence.calls) && evidence.calls.length === Math.min(count, MAX_WEB_CALLS) &&
    evidence.calls_truncated === (count > MAX_WEB_CALLS) && evidence.calls.every(validCall) &&
    (enabled || (count === 0 && !evidence.search_performed && !evidence.page_fetch_performed));
}

function validMetadata(metadata) {
  if (!hasFields(metadata, METADATA_FIELDS)) return false;
  const {
    provider, requested_model, model, requested_effort, reported_effort, web_search,
    web_calls, web_evidence, output_tokens, provider_elapsed_seconds, input_fields, stored,
  } = metadata;
  return typeof provider === "string" && typeof requested_model === "string" &&
    (model === null || typeof model === "string") && typeof requested_effort === "string" &&
    (reported_effort === null || typeof reported_effort === "string") && (stored === false || stored === null) &&
    typeof web_search === "boolean" && Number.isSafeInteger(web_calls) && web_calls >= 0 &&
    validWebEvidence(web_evidence, web_calls, web_search) &&
    (output_tokens === null || (Number.isSafeInteger(output_tokens) && output_tokens >= 0)) &&
    (provider_elapsed_seconds === null || (Number.isFinite(provider_elapsed_seconds) &&
      provider_elapsed_seconds >= 0 && provider_elapsed_seconds <= MAX_WORKER_ELAPSED_MS / 1000)) &&
    Array.isArray(input_fields) && input_fields.length === 2 && input_fields[0] === "question" &&
    input_fields[1] === "context" && metadata.new_request === true;
}

export function validResult(result) {
  const fallbackFields = Object.hasOwn(result ?? {}, "fallback") ? ["fallback"] : [];
  if (fallbackFields.length && (!hasFields(result.fallback, ["from_provider", "reason"]) ||
      !PROVIDERS.includes(result.fallback.from_provider) || !FAILURE_STATUSES.has(result.fallback.reason))) {
    return false;
  }
  if (result?.status !== "b_complete") {
    return hasFields(result, ["status", ...fallbackFields]) && FAILURE_STATUSES.has(result.status);
  }
  return hasFields(result, ["status", "answer", "sources", "metadata", ...fallbackFields]) &&
    validText(result.answer, MAX_REQUEST_BYTES) &&
    validMetadata(result.metadata) && Array.isArray(result.sources) && result.sources.length <= MAX_SOURCES &&
    (result.metadata.web_search || result.sources.length === 0) && result.sources.every(validSource);
}

export function matchesRegisteredOptions(result, registration) {
  const { provider, model, reasoning_effort, web_search } = registration;
  if (result.fallback && result.fallback.from_provider !== provider) return false;
  if (result.status !== "b_complete") return true;
  const metadata = result.metadata;
  const actualProvider = result.fallback ? PROVIDERS.find((candidate) => candidate !== provider) : provider;
  const actualModel = result.fallback ? modelForProvider(actualProvider) : model;
  return metadata.provider === actualProvider && metadata.requested_model === actualModel &&
    (metadata.model === null || metadata.model === actualModel) && metadata.requested_effort === reasoning_effort &&
    (metadata.reported_effort === null || metadata.reported_effort === reasoning_effort) &&
    metadata.web_search === Boolean(web_search) && metadata.stored === (actualProvider === "gpt" ? false : null);
}

export async function readCompletion(request) {
  if (!(request instanceof Request)) return { error: 400 };
  if (request.method !== "POST") return { error: 405 };
  const { body: receipt, error } = await readJson(request, MAX_REQUEST_BYTES);
  if (error) return { error };

  if (!hasFields(receipt, RECEIPT_FIELDS) || receipt.kind !== "crosscheck" ||
      !isWireUuid(receipt.job_id) || !isWireUuid(receipt.execution_id) ||
      !validTime(receipt.worker_started_at) || !validTime(receipt.worker_finished_at) ||
      !Number.isInteger(receipt.worker_elapsed_ms) || receipt.worker_elapsed_ms < 0 ||
      receipt.worker_elapsed_ms > MAX_WORKER_ELAPSED_MS) {
    return { error: 400 };
  }
  if (!validResult(receipt.result)) return { error: 400 };
  const resultBytes = encoder.encode(JSON.stringify(receipt.result));
  if (resultBytes.byteLength > MAX_RESULT_BYTES) return { error: 413 };
  return { receipt, resultBytes };
}
