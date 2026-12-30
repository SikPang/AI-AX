import { openBytes, sealBytes } from "./storage-cipher.mjs";

export { importStorageKey as importQuestionKey } from "./storage-cipher.mjs";

const encoder = new TextEncoder();
// Preserve a leading U+FEFF in the registered text.
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const QUESTION_PURPOSE = "crosscheck.question-registration";
export const MAX_QUESTION_BYTES = 8192;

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
