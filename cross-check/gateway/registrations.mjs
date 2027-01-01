import {
  DB_NOW_MS, EXECUTION_AND_RETURN_MS, MAX_DRAFT_BYTES, PICKUP_MS, REASONING_EFFORTS, VISIBLE_JOB,
  isAuthenticatedId, isProviderModel, isRequestId, isWireUuid, modelForProvider, validText,
} from "./contracts.mjs";
import {
  MAX_QUESTION_BYTES, MAX_REGISTRATION_RECEIPT_BYTES, importQuestionKey, sealQuestion,
  sealRegistrationReceipt, verifyRegistrationReceipt,
} from "./question-cipher.mjs";
import { deriveUuid, importRequestKey } from "./storage-cipher.mjs";

const OPTION_FIELDS = ["provider", "model", "reasoning_effort", "web_search"];
const REGISTRATION_FIELDS = ["question", ...OPTION_FIELDS];
const CROSSCHECK_FIELDS = ["test_question_id", "registration_receipt", "question", "context", "initial_answer", ...OPTION_FIELDS];
const MAX_PENDING = 4;

const FIND_REGISTRATION = `
    WITH clock(now_ms) AS (SELECT ${DB_NOW_MS})
    SELECT r.id, r.owner_id, r.provider, r.model,
           r.reasoning_effort, r.web_search, r.registered_at, r.expires_at,
           j.id AS job_id, clock.now_ms AS observed_at
    FROM question_registrations AS r CROSS JOIN clock
    LEFT JOIN jobs AS j ON j.registration_id = r.id AND ${VISIBLE_JOB}
    WHERE r.id = ? AND r.owner_id = ?`;

// Admission and enqueue commit in one D1 batch. The second statement only
// selects the exact encrypted row prepared for this registration.
const INSERT_REGISTRATION = `
    WITH clock(now_ms) AS (SELECT ${DB_NOW_MS})
    INSERT INTO question_registrations (
        id, owner_id, question_ciphertext, provider, model, reasoning_effort, web_search, registered_at
    )
    SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8 FROM clock
    WHERE (SELECT COUNT(*) FROM jobs
           WHERE (state = 'queued' AND claim_by > clock.now_ms)
              OR (state = 'claimed' AND deadline_at > clock.now_ms)) < ?9
    RETURNING expires_at`;

const INSERT_JOB = `
    WITH clock(now_ms) AS (SELECT ${DB_NOW_MS})
    INSERT INTO jobs (id, registration_id, owner_id, provider, queued_at, claim_by, deadline_at)
    SELECT ?1, r.id, r.owner_id, r.provider, clock.now_ms, clock.now_ms + ?4, clock.now_ms + ?4 + ?5
    FROM question_registrations AS r CROSS JOIN clock
    WHERE r.id = ?2 AND r.question_ciphertext = ?3
    RETURNING id AS job_id`;

function isRecord(value) {
  return value !== null && typeof value === "object" &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function parseRegistration(input, defaultWebSearch) {
  if (!isRecord(input) || !Object.keys(input).every((name) => REGISTRATION_FIELDS.includes(name)) ||
      !Object.hasOwn(input, "question") || !validText(input.question, MAX_QUESTION_BYTES)) {
    return null;
  }
  const { question, provider = "claude", reasoning_effort = "high", web_search = defaultWebSearch } = input;
  const { model = modelForProvider(provider) } = input;
  if (!isProviderModel(provider, model) ||
      !REASONING_EFFORTS.includes(reasoning_effort) || typeof web_search !== "boolean") {
    return null;
  }
  return { question, provider, model, reasoning_effort, web_search };
}

function normalizeForDraftMatch(text) {
  return text.normalize("NFKC").toUpperCase().toLowerCase().replace(/[\p{White_Space}\uFEFF]+/gu, " ").trim();
}

/**
 * Service layer for trusted Gateway callers. Pass the verified user ID separately
 * from JSON arguments. Supply a dedicated key of 32 random bytes in standard Base64.
 */
export function createRegistrationService({ db, questionEncryptionKey }) {
  let importedKey;
  let importedRequestKey;
  const getKey = () => importedKey ??= importQuestionKey(questionEncryptionKey);
  const getRequestKey = () => importedRequestKey ??= importRequestKey(questionEncryptionKey);
  const findRegistration = (id, ownerId) => db.prepare(FIND_REGISTRATION).bind(id, ownerId).first();

  const registered = (row, jobId, receipt, expiresAt, includeOptions) => ({
    status: "registered", test_question_id: row.id, job_id: jobId,
    registration_receipt: receipt, expires_at: new Date(expiresAt).toISOString(),
    ...(includeOptions && {
      provider: row.provider, model: row.model, reasoning_effort: row.reasoning_effort,
      web_search: Boolean(row.web_search),
    }),
  });

  // Answer a repeated request from the stored registration without queueing again.
  // The derived Job ID binds the question even after the Worker erased its text.
  async function replayRequest(key, ownerId, id, jobId, registration, requestedWebSearch) {
    const row = await findRegistration(id, ownerId);
    if (!row) return null;
    if (row.expires_at <= row.observed_at) return { status: "test_question_expired" };
    const { question, provider, model, reasoning_effort } = registration;
    if (row.job_id !== jobId || row.provider !== provider || row.model !== model ||
        row.reasoning_effort !== reasoning_effort ||
        (requestedWebSearch !== undefined && Boolean(row.web_search) !== requestedWebSearch)) {
      return { status: "request_id_conflict" };
    }
    // An omitted option keeps the original setting even after a default changes.
    return registered(row, jobId, await sealRegistrationReceipt(key, row, jobId, question), row.expires_at, true);
  }

  async function registerQuestion(authenticatedUserId, input, { requestId } = {}) {
    if (!isAuthenticatedId(authenticatedUserId)) return { status: "unauthorized" };
    const isChatStart = requestId !== undefined;
    const registration = parseRegistration(input, isChatStart);
    if (!registration) return { status: "invalid_arguments" };
    const { question, provider, model, reasoning_effort, web_search } = registration;

    try {
      const key = await getKey();
      let id = crypto.randomUUID();
      let jobId = crypto.randomUUID();
      let replay = () => null;
      if (isChatStart) {
        const requestKey = await getRequestKey();
        id = await deriveUuid(requestKey, ["registration", authenticatedUserId, requestId]);
        jobId = await deriveUuid(requestKey, ["job", id, question]);
        replay = () => replayRequest(key, authenticatedUserId, id, jobId, registration, input.web_search);
        const repeated = await replay();
        if (repeated) return repeated;
      }
      const { registered_at } = await db.prepare(`SELECT ${DB_NOW_MS} AS registered_at`).first();
      if (!Number.isSafeInteger(registered_at)) return { status: "queue_unavailable" };
      const row = {
        id, owner_id: authenticatedUserId, provider, model, reasoning_effort,
        web_search: Number(web_search), registered_at,
      };
      const ciphertext = await sealQuestion(key, row, question);
      const receipt = await sealRegistrationReceipt(key, row, jobId, question);
      let writes;
      try {
        writes = await db.batch([
          db.prepare(INSERT_REGISTRATION).bind(
            row.id, row.owner_id, ciphertext, provider, model, reasoning_effort, row.web_search, registered_at,
            MAX_PENDING,
          ),
          db.prepare(INSERT_JOB).bind(jobId, row.id, ciphertext, PICKUP_MS, EXECUTION_AND_RETURN_MS),
        ]);
      } catch (error) {
        // A concurrent copy of this request may have committed first.
        const repeated = await replay();
        if (repeated) return repeated;
        throw error;
      }
      const stored = writes[0].results[0];
      const job = writes[1].results[0];
      if (!stored && !job) return await replay() ?? { status: "queue_full" };
      if (!stored || job?.job_id !== jobId) return { status: "queue_unavailable" };
      return registered(row, jobId, receipt, stored.expires_at, isChatStart);
    } catch {
      return { status: "queue_unavailable" };
    }
  }

  // The Chat entry point: register the question it was given and return identifiers
  // only. B's answer is never part of this response.
  async function startCrosscheck(authenticatedUserId, args) {
    if (!isAuthenticatedId(authenticatedUserId)) return { status: "chat_user_required" };
    if (!isRecord(args)) return { status: "invalid_arguments" };
    const { request_id: requestId, ...input } = args;
    if (!isRequestId(requestId)) return { status: "invalid_arguments" };
    return registerQuestion(authenticatedUserId, input, { requestId });
  }

  async function verifyRegisteredJob(authenticatedUserId, input, { signal } = {}) {
    if (!isAuthenticatedId(authenticatedUserId)) return { status: "chat_user_required" };
    if (!isRecord(input)) return { status: "invalid_arguments" };
    if (!Object.hasOwn(input, "test_question_id") || input.test_question_id === "") {
      return { status: "original_question_unverified" };
    }
    const {
      test_question_id: id, registration_receipt: receipt, question, context, initial_answer,
      provider, model, reasoning_effort, web_search,
    } = input;
    if (!isWireUuid(id) ||
        !Object.keys(input).every((field) => CROSSCHECK_FIELDS.includes(field)) ||
        !CROSSCHECK_FIELDS.every((field) => Object.hasOwn(input, field)) ||
        context !== "" || typeof web_search !== "boolean" ||
        !validText(receipt, MAX_REGISTRATION_RECEIPT_BYTES) ||
        !validText(question, MAX_QUESTION_BYTES) || !validText(initial_answer, MAX_DRAFT_BYTES)) {
      return { status: "invalid_arguments" };
    }

    try {
      signal?.throwIfAborted();
      const row = await findRegistration(id, authenticatedUserId);
      signal?.throwIfAborted();
      if (!row) return { status: "test_question_not_found" };
      if (row.job_id === null) {
        return { status: row.expires_at <= row.observed_at ? "test_question_expired" : "job_not_found" };
      }
      if (!await verifyRegistrationReceipt(await getKey(), row, row.job_id, question, receipt)) {
        return { status: "test_question_mismatch" };
      }
      if (row.provider !== provider || row.model !== model || row.reasoning_effort !== reasoning_effort ||
          Boolean(row.web_search) !== web_search) {
        return { status: "test_question_options_mismatch" };
      }

      // A's draft is used only for comparison validation after the Job is queued.
      const draft = normalizeForDraftMatch(initial_answer);
      if (!draft || normalizeForDraftMatch(question).includes(draft)) return { status: "invalid_arguments" };

      signal?.throwIfAborted();
      return { status: "verified", job_id: row.job_id };
    } catch {
      return { status: "queue_unavailable" };
    }
  }

  return { registerQuestion, startCrosscheck, verifyRegisteredJob };
}
