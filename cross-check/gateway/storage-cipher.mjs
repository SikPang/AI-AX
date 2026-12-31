const encoder = new TextEncoder();
const ENVELOPE_VERSION = "v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;

function encodeBase64(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

function decodeBase64(value) {
  if (typeof value !== "string") throw new TypeError("Expected Base64 text");
  const bytes = Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
  if (encodeBase64(bytes) !== value) throw new TypeError("Expected canonical Base64");
  return bytes;
}

// A canonical Base64 encoding of 32 bytes ends with one padding character
// and a third sextet whose two unused bits are zero.
export function validStorageKey(value) {
  return typeof value === "string" && value.length === 44 &&
    /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/.test(value);
}

export function validStorageKeys({ questionEncryptionKey, resultEncryptionKey }) {
  return validStorageKey(questionEncryptionKey) && validStorageKey(resultEncryptionKey) &&
    questionEncryptionKey !== resultEncryptionKey;
}

export async function importStorageKey(value) {
  if (!validStorageKey(value)) throw new TypeError("Invalid storage key");
  const bytes = decodeBase64(value);
  try {
    return await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
  } finally {
    bytes.fill(0);
  }
}

// A separate HMAC key derived from a storage key, for stable request identifiers.
export async function importRequestKey(value) {
  if (!validStorageKey(value)) throw new TypeError("Invalid storage key");
  const bytes = decodeBase64(value);
  try {
    const base = await crypto.subtle.importKey("raw", bytes, "HKDF", false, ["deriveKey"]);
    return await crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: encoder.encode("crosscheck.request-id") },
      base, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign"],
    );
  } finally {
    bytes.fill(0);
  }
}

// Return a keyed, repeatable UUID (version 8) for the given fields.
export async function deriveUuid(key, fields) {
  const tag = await crypto.subtle.sign("HMAC", key, encoder.encode(JSON.stringify(fields)));
  const bytes = new Uint8Array(tag).slice(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function parameters(iv, purpose, fields) {
  const additionalData = encoder.encode(JSON.stringify([purpose, ENVELOPE_VERSION, ...fields]));
  return { name: "AES-GCM", iv, additionalData, tagLength: TAG_BYTES * 8 };
}

export async function sealBytes(key, purpose, fields, bytes) {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ciphertext = await crypto.subtle.encrypt(parameters(iv, purpose, fields), key, bytes);
  return JSON.stringify([ENVELOPE_VERSION, encodeBase64(iv), encodeBase64(new Uint8Array(ciphertext))]);
}

export async function openBytes(key, purpose, fields, payload, maxBytes) {
  const maxEnvelopeLength = 32 + 4 * Math.ceil((maxBytes + TAG_BYTES) / 3);
  if (typeof payload !== "string" || payload.length > maxEnvelopeLength) {
    throw new TypeError("Invalid storage envelope");
  }
  const envelope = JSON.parse(payload);
  if (!Array.isArray(envelope) || envelope.length !== 3 || envelope[0] !== ENVELOPE_VERSION) {
    throw new TypeError("Invalid storage envelope");
  }
  const iv = decodeBase64(envelope[1]);
  const ciphertext = decodeBase64(envelope[2]);
  if (iv.length !== IV_BYTES || ciphertext.length <= TAG_BYTES || ciphertext.length > maxBytes + TAG_BYTES) {
    throw new TypeError("Invalid storage envelope");
  }
  return crypto.subtle.decrypt(parameters(iv, purpose, fields), key, ciphertext);
}
