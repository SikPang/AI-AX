import {
  DB_NOW_MS, EXECUTION_AND_RETURN_MS, MAX_DRAFT_BYTES, PICKUP_MS, REASONING_EFFORTS, VISIBLE_JOB,
  isAuthenticatedId, isWireUuid, modelForProvider, validText,
} from "./contracts.mjs";
import { MAX_QUESTION_BYTES, importQuestionKey, openQuestion, sealQuestion } from "./question-cipher.mjs";

const OPTION_FIELDS = ["provider", "model", "reasoning_effort", "web_search"];
const REGISTRATION_FIELDS = ["question", ...OPTION_FIELDS];
const CROSSCHECK_FIELDS = ["test_question_id", "question", "context", "initial_answer", ...OPTION_FIELDS];
const MAX_PENDING = 4;

const FIND_REGISTRATION = `
    WITH clock(now_ms) AS (SELECT ${DB_NOW_MS})
    SELECT r.id, r.owner_id, r.question_ciphertext, r.provider, r.model,
           r.reasoning_effort, r.web_search, r.registered_at, r.expires_at,
           j.id AS job_id, clock.now_ms AS observed_at
    FROM question_registrations AS r CROSS JOIN clock
    LEFT JOIN jobs AS j ON j.registration_id = r.id AND ${VISIBLE_JOB}
    WHERE r.id = ? AND r.owner_id = ?`;

// The INSERT consumes the registration through jobs.registration_id. Keep the
// encrypted question available for the later claim, and recheck eligibility in SQL.
const INSERT_JOB = `
    WITH clock(now_ms) AS (SELECT ${DB_NOW_MS})
    INSERT INTO jobs (id, registration_id, owner_id, provider, queued_at, claim_by, deadline_at)
    SELECT ?1, r.id, r.owner_id, r.provider, clock.now_ms, clock.now_ms + ?5, clock.now_ms + ?5 + ?6
    FROM question_registrations AS r CROSS JOIN clock
    WHERE r.id = ?2 AND r.owner_id = ?3
      AND r.registered_at <= clock.now_ms AND clock.now_ms < r.expires_at AND r.question_ciphertext = ?4
      AND NOT EXISTS (SELECT 1 FROM jobs WHERE registration_id = r.id)
      AND (SELECT COUNT(*) FROM jobs
           WHERE (state = 'queued' AND claim_by > clock.now_ms)
              OR (state = 'claimed' AND deadline_at > clock.now_ms)) < ?7
    RETURNING id AS job_id`;

function isRecord(value) {
  return value !== null && typeof value === "object" &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function parseRegistration(input) {
  if (!isRecord(input) || !Object.keys(input).every((name) => REGISTRATION_FIELDS.includes(name)) ||
      !Object.hasOwn(input, "question") || !validText(input.question, MAX_QUESTION_BYTES)) {
    return null;
  }
  const { question, provider = "gpt", reasoning_effort = "medium", web_search = false } = input;
  const expectedModel = modelForProvider(provider);
  const { model = expectedModel } = input;
  if (!expectedModel || expectedModel !== model ||
      !REASONING_EFFORTS.includes(reasoning_effort) || typeof web_search !== "boolean") {
    return null;
  }
  return { question, provider, model, reasoning_effort, web_search };
}

function normalizeForDraftMatch(text) {
  return text.normalize("NFKC").toUpperCase().toLowerCase().replace(/[\p{White_Space}\uFEFF]+/gu, " ").trim();
}

function registrationStatus(row) {
  if (!row) return { status: "test_question_not_found" };
  if (row.job_id !== null) return { status: "test_question_already_used", job_id: row.job_id };
  if (!Number.isSafeInteger(row.observed_at)) return { status: "queue_unavailable" };
  if (row.expires_at <= row.observed_at) return { status: "test_question_expired" };
  if (row.question_ciphertext === null || row.registered_at > row.observed_at) {
    return { status: "queue_unavailable" };
  }
  return null;
}

/**
 * Service layer for trusted Gateway callers. Pass the verified user ID separately
 * from JSON arguments. Supply a dedicated key of 32 random bytes in standard Base64.
 */
export function createRegistrationService({ db, questionEncryptionKey }) {
  let importedKey;
  const getKey = () => importedKey ??= importQuestionKey(questionEncryptionKey);
  const findRegistration = (id, ownerId) => db.prepare(FIND_REGISTRATION).bind(id, ownerId).first();

  async function registerQuestion(authenticatedUserId, input) {
    if (!isAuthenticatedId(authenticatedUserId)) return { status: "unauthorized" };
    const registration = parseRegistration(input);
    if (!registration) return { status: "invalid_arguments" };
    const { question, provider, model, reasoning_effort, web_search } = registration;

    try {
      const key = await getKey();
      const { registered_at } = await db.prepare(`SELECT ${DB_NOW_MS} AS registered_at`).first();
      if (!Number.isSafeInteger(registered_at)) return { status: "queue_unavailable" };
      const row = {
        id: crypto.randomUUID(), owner_id: authenticatedUserId, provider, model, reasoning_effort,
        web_search: Number(web_search), registered_at,
      };
      const ciphertext = await sealQuestion(key, row, question);
      const stored = await db.prepare(`
          INSERT INTO question_registrations (
              id, owner_id, question_ciphertext, provider, model, reasoning_effort, web_search, registered_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING expires_at
      `).bind(row.id, row.owner_id, ciphertext, provider, model, reasoning_effort, row.web_search, row.registered_at).first();
      return {
        status: "registered", test_question_id: row.id, expires_at: new Date(stored.expires_at).toISOString(),
      };
    } catch {
      return { status: "queue_unavailable" };
    }
  }

  async function createJob(authenticatedUserId, input, { signal } = {}) {
    if (!isAuthenticatedId(authenticatedUserId)) return { status: "chat_user_required" };
    if (!isRecord(input)) return { status: "invalid_arguments" };
    if (!Object.hasOwn(input, "test_question_id") || input.test_question_id === "") {
      return { status: "original_question_unverified" };
    }
    const {
      test_question_id: id, question, context, initial_answer, provider, model, reasoning_effort, web_search,
    } = input;
    if (!isWireUuid(id) ||
        !Object.keys(input).every((field) => CROSSCHECK_FIELDS.includes(field)) ||
        !CROSSCHECK_FIELDS.every((field) => Object.hasOwn(input, field)) ||
        context !== "" || typeof web_search !== "boolean" ||
        !validText(question, MAX_QUESTION_BYTES) || !validText(initial_answer, MAX_DRAFT_BYTES)) {
      return { status: "invalid_arguments" };
    }

    try {
      signal?.throwIfAborted();
      const row = await findRegistration(id, authenticatedUserId);
      signal?.throwIfAborted();
      const status = registrationStatus(row);
      if (status) return status;

      const registeredQuestion = await openQuestion(await getKey(), row);
      if (!validText(registeredQuestion, MAX_QUESTION_BYTES)) return { status: "queue_unavailable" };
      if (registeredQuestion !== question) return { status: "test_question_mismatch" };
      if (row.provider !== provider || row.model !== model || row.reasoning_effort !== reasoning_effort ||
          Boolean(row.web_search) !== web_search) {
        return { status: "test_question_options_mismatch" };
      }

      // Apply the PoC's draft-containment check only to validation. Neither the
      // supplied draft nor the supplied question is bound into the Job INSERT.
      const draft = normalizeForDraftMatch(initial_answer);
      if (!draft || normalizeForDraftMatch(registeredQuestion).includes(draft)) return { status: "invalid_arguments" };

      signal?.throwIfAborted();
      const job = await db.prepare(INSERT_JOB).bind(
        crypto.randomUUID(), id, authenticatedUserId, row.question_ciphertext,
        PICKUP_MS, EXECUTION_AND_RETURN_MS, MAX_PENDING,
      ).first();
      if (job) return { status: "queued", job_id: job.job_id };

      signal?.throwIfAborted();
      const current = await findRegistration(id, authenticatedUserId);
      const currentStatus = registrationStatus(current);
      if (currentStatus) return currentStatus;
      if (current.question_ciphertext !== row.question_ciphertext) return { status: "queue_unavailable" };
      return { status: "queue_full" };
    } catch {
      return { status: "queue_unavailable" };
    }
  }

  return { registerQuestion, createJob };
}
