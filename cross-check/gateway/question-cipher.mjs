const encoder = new TextEncoder();
// Preserve a leading U+FEFF in the registered text.
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const ENVELOPE_VERSION = "v1";
const QUESTION_PURPOSE = "crosscheck.question-registration";
const IV_BYTES = 12;
const TAG_BYTES = 16;
export const MAX_QUESTION_BYTES = 8192;

function encodeBase64(bytes) {
  return btoa(String.fromCharCode(...bytes));
}

function decodeBase64(value) {
  if (typeof value !== "string") throw new TypeError("Expected Base64 text");
  const bytes = Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
  if (encodeBase64(bytes) !== value) throw new TypeError("Expected canonical Base64");
  return bytes;
}

export async function importQuestionKey(value) {
  if (typeof value !== "string" || value.length !== 44) {
    throw new TypeError("Invalid registration encryption key");
  }
  const bytes = decodeBase64(value);
  try {
    if (bytes.length !== 32) throw new TypeError("Invalid registration encryption key");
    return await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
  } finally {
    bytes.fill(0);
  }
}

function parameters(registration, iv) {
  const { id, owner_id, provider, model, reasoning_effort, web_search, registered_at } = registration;
  const additionalData = encoder.encode(JSON.stringify([
    QUESTION_PURPOSE, ENVELOPE_VERSION, id, owner_id, provider, model,
    reasoning_effort, web_search, registered_at,
  ]));
  return { name: "AES-GCM", iv, additionalData, tagLength: TAG_BYTES * 8 };
}

export async function sealQuestion(key, registration, question) {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ciphertext = await crypto.subtle.encrypt(
    parameters(registration, iv), key, encoder.encode(question),
  );
  return JSON.stringify([ENVELOPE_VERSION, encodeBase64(iv), encodeBase64(new Uint8Array(ciphertext))]);
}

export async function openQuestion(key, registration) {
  const payload = registration.question_ciphertext;
  const maxEnvelopeLength = 32 + 4 * Math.ceil((MAX_QUESTION_BYTES + TAG_BYTES) / 3);
  if (typeof payload !== "string" || payload.length > maxEnvelopeLength) {
    throw new TypeError("Invalid registration envelope");
  }
  const envelope = JSON.parse(payload);
  if (!Array.isArray(envelope) || envelope.length !== 3 || envelope[0] !== ENVELOPE_VERSION) {
    throw new TypeError("Invalid registration envelope");
  }
  const iv = decodeBase64(envelope[1]);
  const ciphertext = decodeBase64(envelope[2]);
  if (iv.length !== IV_BYTES || ciphertext.length <= TAG_BYTES ||
      ciphertext.length > MAX_QUESTION_BYTES + TAG_BYTES) {
    throw new TypeError("Invalid registration envelope");
  }
  const plaintext = await crypto.subtle.decrypt(parameters(registration, iv), key, ciphertext);
  return decoder.decode(plaintext);
}
