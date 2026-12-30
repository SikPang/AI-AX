import { parseStrictJson } from "./strict-json.mjs";

const decoder = new TextDecoder("utf-8", { fatal: true });
const NO_STORE = { "cache-control": "no-store" };

export function jsonResponse(status, body, headers) {
  return Response.json(body, { status, headers: { ...NO_STORE, ...headers } });
}

export function emptyResponse(status, headers) {
  return new Response(null, { status, headers: { ...NO_STORE, ...headers } });
}

export function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function readJson(request, limit) {
  const mediaType = request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  const encoding = request.headers.get("content-encoding")?.trim().toLowerCase() ?? "identity";
  if (mediaType !== "application/json" || encoding !== "identity") return { error: 415 };
  const { signal } = request;
  if (!request.body || request.bodyUsed || request.body.locked) return { error: 400 };

  const bytes = new Uint8Array(limit);
  let size = 0;
  const reader = request.body.getReader();
  const cancelRead = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancelRead, { once: true });
  try {
    if (signal.aborted) {
      cancelRead();
      return { error: 400 };
    }
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      if (size + value.byteLength > limit) {
        cancelRead();
        return { error: 413 };
      }
      bytes.set(value, size);
      size += value.byteLength;
    }
    return { body: parseStrictJson(decoder.decode(bytes.subarray(0, size))) };
  } catch {
    return { error: 400 };
  } finally {
    signal.removeEventListener("abort", cancelRead);
    reader.releaseLock();
  }
}
