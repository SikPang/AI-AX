import { openBytes, sealBytes } from "./storage-cipher.mjs";

export { importStorageKey as importQuestionKey } from "./storage-cipher.mjs";

const encoder = new TextEncoder();
// Preserve a leading U+FEFF in the registered text.
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const QUESTION_PURPOSE = "crosscheck.question-registration";
const RECEIPT_PURPOSE = "crosscheck.registered-job";
const RECEIPT_MARKER = Uint8Array.of(1);
export const MAX_QUESTION_BYTES = 8192;
export const MAX_REGISTRATION_RECEIPT_BYTES = 64;

function registrationFields(registration) {
  const { id, owner_id, provider, model, reasoning_effort, web_search, registered_at } = registration;
  return [id, owner_id, provider, model, reasoning_effort, web_search, registered_at];
}

export function sealQuestion(key, registration, question) {
  return sealBytes(key, QUESTION_PURPOSE, registrationFields(registration), encoder.encode(question));
}

export async function openQuestion(key, registration) {
  const plaintext = await openBytes(
    key, QUESTION_PURPOSE, registrationFields(registration), registration.question_ciphertext, MAX_QUESTION_BYTES,
  );
  return decoder.decode(plaintext);
}

// Authenticate the exact question and immutable registration fields without
// keeping another copy of the question after the Worker claim.
export function sealRegistrationReceipt(key, registration, jobId, question) {
  return sealBytes(key, RECEIPT_PURPOSE, [...registrationFields(registration), jobId, question], RECEIPT_MARKER);
}

export async function verifyRegistrationReceipt(key, registration, jobId, question, receipt) {
  try {
    const bytes = await openBytes(
      key, RECEIPT_PURPOSE, [...registrationFields(registration), jobId, question], receipt, RECEIPT_MARKER.length,
    );
    return new Uint8Array(bytes)[0] === RECEIPT_MARKER[0];
  } catch {
    return false;
  }
}
