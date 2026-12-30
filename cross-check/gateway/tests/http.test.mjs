import assert from "node:assert/strict";
import { test } from "node:test";

import { readJson } from "../http.mjs";

const HEADERS = { "content-type": "application/json" };
const ENDPOINT = "https://queue.invalid";
const MAX_BYTES = 64;
const jsonRequest = (body) => new Request(ENDPOINT, { method: "POST", headers: HEADERS, body, duplex: "half" });

test("HTTP JSON checks duplicate keys at every depth using decoded field names", async () => {
  for (const raw of [
    '{"question":"one","question":"two"}',
    '{"params":[{"result":{"status":1,"statu\\u0073":2}}]}',
    '{"nested":{"id":1,"\\u0069d":2}}',
    '{"nested":{"__proto__":1,"__proto__":2}}',
    "[".repeat(65) + "0" + "]".repeat(65),
  ]) {
    assert.deepEqual(await readJson(jsonRequest(raw), 1024), { error: 400 });
  }
  const body = { text: 'literal "id": 2 and [a] {b}', items: [{ id: 1 }, { id: 2 }] };
  assert.deepEqual(await readJson(jsonRequest(JSON.stringify(body)), 1024), { body });
});

test("HTTP JSON uses wire bytes at the exact cap and rejects invalid UTF-8", async () => {
  const text = '"' + "한".repeat(20) + 'ab"';
  assert.equal(new TextEncoder().encode(text).length, MAX_BYTES);
  assert.deepEqual(await readJson(jsonRequest(text), MAX_BYTES), { body: "한".repeat(20) + "ab" });
  assert.deepEqual(await readJson(jsonRequest(text + " "), MAX_BYTES), { error: 413 });
  const invalid = Uint8Array.of(34, 0xc0, 0xaf, 34);
  assert.deepEqual(await readJson(jsonRequest(invalid), MAX_BYTES), { error: 400 });
});

test("an aborted HTTP body reader releases the stream without waiting for more chunks", { timeout: 2_000 }, async () => {
  const controller = new AbortController();
  const reading = Promise.withResolvers();
  let cancelled = false;
  const body = new ReadableStream({
    pull() {
      reading.resolve();
      return new Promise(() => {});
    },
    cancel() {
      cancelled = true;
    },
  });
  const request = new Request(ENDPOINT, {
    method: "POST", headers: HEADERS, body, signal: controller.signal, duplex: "half",
  });
  const result = readJson(request, MAX_BYTES);
  await reading.promise;
  controller.abort();

  assert.deepEqual(await result, { error: 400 });
  assert.equal(cancelled, true);
  assert.equal(request.body.locked, false);
});
