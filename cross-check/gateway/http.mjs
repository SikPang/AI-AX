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
  if (!request.body || request.bodyUsed || request.body.locked) return { error: 400 };

  const bytes = new Uint8Array(limit);
  let size = 0;
  const reader = request.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > limit) {
        void reader.cancel().catch(() => {});
        return { error: 413 };
      }
      bytes.set(value, size);
      size += value.byteLength;
    }
    return { body: JSON.parse(decoder.decode(bytes.subarray(0, size))) };
  } catch {
    return { error: 400 };
  } finally {
    reader.releaseLock();
  }
}
