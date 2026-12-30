import {
  DB_NOW_MS, EXECUTION_AND_RETURN_MS, PICKUP_MS, isAuthenticatedId, modelForProvider, validText,
} from "./contracts.mjs";
import { MAX_QUESTION_BYTES, importQuestionKey, openQuestion } from "./question-cipher.mjs";

const NO_STORE = { "cache-control": "no-store" };
const MAX_CLAIM_MS = PICKUP_MS + EXECUTION_AND_RETURN_MS;

const CLAIM_JOB = `
    WITH clock(now_ms) AS (SELECT ${DB_NOW_MS})
    UPDATE jobs
    SET state = 'claimed', claim_id = ?1, claim_worker_id = ?2,
        claimed_at = (SELECT now_ms FROM clock)
    WHERE state = 'queued' AND id = (
        SELECT candidate.id
        FROM jobs AS candidate
        JOIN question_registrations AS r
          ON r.id = candidate.registration_id AND r.owner_id = candidate.owner_id AND r.provider = candidate.provider
        CROSS JOIN clock
        WHERE candidate.state = 'queued'
          AND candidate.owner_id IN (SELECT value FROM json_each(?3))
          AND candidate.provider IN (SELECT value FROM json_each(?4))
          AND candidate.queued_at <= clock.now_ms AND candidate.claim_by > clock.now_ms
          AND candidate.deadline_at > clock.now_ms AND r.question_ciphertext IS NOT NULL
        ORDER BY candidate.queued_at, candidate.id
        LIMIT 1
    )
    RETURNING id`;

// Completion must resolve the stored claim ID using the wire job_id and the
// verified worker identity before creating a result.
const CLAIM_MATCH = "j.id = ?1 AND j.claim_id = ?2 AND j.claim_worker_id = ?3 AND j.state = 'claimed'";

const READ_CLAIMED_QUESTION = `
    SELECT r.id, r.owner_id, r.provider, r.model, r.reasoning_effort, r.web_search,
           r.registered_at, r.question_ciphertext
    FROM jobs AS j
    JOIN question_registrations AS r
      ON r.id = j.registration_id AND r.owner_id = j.owner_id AND r.provider = j.provider
    WHERE ${CLAIM_MATCH} AND r.question_ciphertext IS NOT NULL`;

// Read the remaining time after decryption. Erase the input before it can be
// handed off, including when an authenticated envelope cannot be opened.
const FINISH_HANDOFF = `
    UPDATE question_registrations SET question_ciphertext = NULL
    WHERE question_ciphertext IS NOT NULL AND id = (
        SELECT j.registration_id FROM jobs AS j WHERE ${CLAIM_MATCH}
    )
    RETURNING (SELECT deadline_at - max(${DB_NOW_MS}, claimed_at) FROM jobs WHERE id = ?1) AS remaining_ms`;

function json(status, body) {
  return Response.json(body, { status, headers: NO_STORE });
}

function noJob() {
  return new Response(null, { status: 204, headers: NO_STORE });
}

/**
 * Pass a worker identity and owner scope from the trusted credential adapter,
 * separately from the provider selection made by that worker.
 */
export function createClaimService({ db, questionEncryptionKey }) {
  let questionKey;

  async function claimJob(authenticatedWorker, enabledProviders) {
    const { id: workerId, ownerIds } = authenticatedWorker ?? {};
    if (!isAuthenticatedId(workerId) || !Array.isArray(ownerIds) || !ownerIds.every(isAuthenticatedId)) {
      return json(401, { status: "unauthorized" });
    }
    if (!Array.isArray(enabledProviders) || !enabledProviders.every(modelForProvider)) {
      return json(400, { status: "invalid_arguments" });
    }
    if (!ownerIds.length || !enabledProviders.length) return noJob();

    try {
      const allowedOwners = JSON.stringify(ownerIds);
      const providers = JSON.stringify(enabledProviders);
      const key = await (questionKey ??= importQuestionKey(questionEncryptionKey));
      const claimId = crypto.randomUUID();
      const claimed = await db.prepare(CLAIM_JOB).bind(claimId, workerId, allowedOwners, providers).first();
      if (!claimed) return noJob();

      // Commit the claim before reading the ciphertext. A failed or lost handoff
      // leaves the Job claimed, so the next poll cannot execute it again.
      const binding = [claimed.id, claimId, workerId];
      const registration = await db.prepare(READ_CLAIMED_QUESTION).bind(...binding).first();
      if (!registration) return noJob();

      let question;
      let handoff;
      try {
        question = await openQuestion(key, registration);
      } finally {
        handoff = await db.prepare(FINISH_HANDOFF).bind(...binding).first();
      }
      if (!handoff) return noJob();

      const remaining = handoff.remaining_ms;
      if (!Number.isSafeInteger(remaining) || remaining > MAX_CLAIM_MS || !validText(question, MAX_QUESTION_BYTES)) {
        return json(503, { status: "queue_unavailable" });
      }
      if (remaining <= 0) return noJob();

      return json(200, {
        job_id: claimed.id,
        kind: "crosscheck",
        input: {
          question,
          context: "",
          provider: registration.provider,
          model: registration.model,
          reasoning_effort: registration.reasoning_effort,
          web_search: Boolean(registration.web_search),
        },
        seconds_remaining: remaining / 1000,
      });
    } catch {
      return json(503, { status: "queue_unavailable" });
    }
  }

  return { claimJob };
}
