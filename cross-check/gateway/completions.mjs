import { matchesRegisteredOptions, readCompletion } from "./completion-contract.mjs";
import { DB_NOW_MS, VISIBLE_JOB, isScopedWorker } from "./contracts.mjs";
import { OWNED_CLAIM, workerJobBinding } from "./job-state.mjs";
import { importResultKey, sealResult } from "./result-cipher.mjs";

const NO_STORE = { "cache-control": "no-store" };

const FIND_COMPLETION = `
    WITH clock(now_ms) AS (SELECT ${DB_NOW_MS})
    SELECT j.state, j.claim_id, j.claimed_at, j.deadline_at, clock.now_ms AS observed_at,
           r.provider, r.model, r.reasoning_effort, r.web_search, saved.execution_id
    FROM jobs AS j
    JOIN question_registrations AS r
      ON r.id = j.registration_id AND r.owner_id = j.owner_id AND r.provider = j.provider
    LEFT JOIN job_results AS saved ON saved.job_id = j.id AND saved.claim_id = j.claim_id
    CROSS JOIN clock
    WHERE ${OWNED_CLAIM} AND ${VISIBLE_JOB}`;

// The trigger commits the result and completed state together. Resolve a racing
// submission by reading its receipt after this guarded INSERT returns no row.
const INSERT_RESULT = `
    WITH clock(now_ms) AS (SELECT ${DB_NOW_MS})
    INSERT INTO job_results (
        job_id, claim_id, execution_id, outcome, result_ciphertext, committed_at,
        worker_started_at, worker_finished_at, worker_elapsed_ms
    )
    SELECT j.id, j.claim_id, ?5, ?6, ?7, clock.now_ms, ?8, ?9, ?10
    FROM jobs AS j CROSS JOIN clock
    WHERE ${OWNED_CLAIM} AND j.claim_id = ?4 AND j.state = 'claimed'
      AND j.claimed_at <= clock.now_ms AND clock.now_ms < j.deadline_at
      AND NOT EXISTS (SELECT 1 FROM job_results WHERE job_id = j.id OR execution_id = ?5)
    RETURNING execution_id`;

function json(status, state) {
  return Response.json({ status: state }, { status, headers: NO_STORE });
}

function replayResponse(job, executionId) {
  // Payload retention and receipt idempotency have separate lifetimes.
  if (job?.state === "completed" && job.execution_id === executionId) return json(200, "already_completed");
  return json(409, "result_rejected");
}

/**
 * Pass Worker identity and owner scope from the trusted credential adapter.
 * Supply the dedicated result key as 32 random bytes in standard Base64.
 * Pass the configured question key to detect accidental reuse before saving.
 */
export function createCompletionService({ db, resultEncryptionKey, questionEncryptionKey }) {
  let resultKey;

  async function completeJob(authenticatedWorker, request) {
    if (!isScopedWorker(authenticatedWorker)) return json(401, "unauthorized");
    if (!authenticatedWorker.ownerIds.length) return json(409, "result_rejected");

    try {
      const { receipt, resultBytes, error } = await readCompletion(request);
      if (error === 405) return json(405, "method_not_allowed");
      if (error) return json(error, "invalid_result");

      const { job_id, execution_id, result, worker_started_at, worker_finished_at, worker_elapsed_ms } = receipt;
      const binding = workerJobBinding(job_id, authenticatedWorker);
      const job = await db.prepare(FIND_COMPLETION).bind(...binding).first();
      if (!job?.claim_id) return json(409, "result_rejected");
      if (!matchesRegisteredOptions(result, job)) return json(400, "invalid_result");
      if (job.state !== "claimed") return replayResponse(job, execution_id);
      if (!Number.isSafeInteger(job.observed_at) || job.observed_at < job.claimed_at || job.observed_at >= job.deadline_at) {
        return json(409, "result_rejected");
      }

      const key = await (resultKey ??= importResultKey(resultEncryptionKey, questionEncryptionKey));
      const ciphertext = await sealResult(key, job_id, execution_id, resultBytes);
      const saved = await db.prepare(INSERT_RESULT).bind(
        ...binding, job.claim_id, execution_id, result.status, ciphertext,
        worker_started_at, worker_finished_at, worker_elapsed_ms,
      ).first();
      if (saved) return json(200, "completed");

      const current = await db.prepare(FIND_COMPLETION).bind(...binding).first();
      return replayResponse(current, execution_id);
    } catch {
      return json(503, "queue_unavailable");
    }
  }

  return { completeJob };
}
