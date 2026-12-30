import { MAX_RESULT_BYTES } from "./contracts.mjs";
import { importStorageKey, openBytes, sealBytes } from "./storage-cipher.mjs";

const RESULT_PURPOSE = "crosscheck.job-result";
const decoder = new TextDecoder("utf-8", { fatal: true });

export async function importResultKey(value, questionKey) {
  if (value === questionKey) throw new TypeError("Result encryption requires a dedicated key");
  return importStorageKey(value);
}

export function sealResult(key, jobId, executionId, bytes) {
  return sealBytes(key, RESULT_PURPOSE, [jobId, executionId], bytes);
}

export async function openResult(key, jobId, executionId, ciphertext) {
  const plaintext = await openBytes(key, RESULT_PURPOSE, [jobId, executionId], ciphertext, MAX_RESULT_BYTES);
  return JSON.parse(decoder.decode(plaintext));
}
