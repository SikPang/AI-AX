import { DB_NOW_MS, VISIBLE_JOB, isAuthenticatedId, isScopedWorker, isWireUuid } from "./contracts.mjs";
import { isObject, jsonResponse } from "./http.mjs";

export const OWNED_CLAIM = "j.id = ?1 AND j.claim_worker_id = ?2 AND j.owner_id IN (SELECT value FROM json_each(?3))";

export function workerJobBinding(jobId, worker) {
  return [jobId, worker.id, JSON.stringify(worker.ownerIds)];
}

const READ_JOB = `
    WITH clock(now_ms) AS (SELECT ${DB_NOW_MS})
    SELECT j.id AS job_id, CASE
        WHEN j.state = 'queued' AND clock.now_ms >= j.claim_by THEN 'expired'
        WHEN j.state = 'claimed' AND clock.now_ms >= j.deadline_at THEN 'timed_out'
        ELSE j.state
    END AS state
    FROM jobs AS j CROSS JOIN clock
    WHERE ${VISIBLE_JOB} AND `;

const OWNED_REGISTRATION = "j.registration_id = ?1 AND j.owner_id = ?2";
const CANCEL_JOB = `
    WITH clock(now_ms) AS (SELECT ${DB_NOW_MS})
    UPDATE jobs AS j SET state = 'cancelled', finished_at = (SELECT now_ms FROM clock)
    WHERE ${OWNED_REGISTRATION}
      AND ((j.state = 'queued' AND (SELECT now_ms FROM clock) >= j.queued_at
                               AND (SELECT now_ms FROM clock) < j.claim_by)
        OR (j.state = 'claimed' AND (SELECT now_ms FROM clock) >= j.claimed_at
                                AND (SELECT now_ms FROM clock) < j.deadline_at))`;

const CLEAR_CANCELLED_QUESTION = `
    UPDATE question_registrations SET question_ciphertext = NULL
    WHERE id = ?1 AND owner_id = ?2 AND question_ciphertext IS NOT NULL
      AND EXISTS (SELECT 1 FROM jobs AS j WHERE ${OWNED_REGISTRATION} AND j.state = 'cancelled')`;

function hasSingleId(body, field) {
  return isObject(body) && Object.keys(body).length === 1 && Object.hasOwn(body, field) && isWireUuid(body[field]);
}

function jobResponse(job) {
  return job ? jsonResponse(200, job) : jsonResponse(404, { status: "job_not_found" });
}

export async function cancelOwnedJob(db, owner, input) {
  if (!isAuthenticatedId(owner)) return jsonResponse(401, { status: "unauthorized" });
  if (!hasSingleId(input, "test_question_id")) return jsonResponse(400, { status: "invalid_arguments" });

  try {
    // The guarded write competes with the completion INSERT. In the same batch,
    // discard only cancelled questions and report the state that actually won.
    const statements = [CANCEL_JOB, CLEAR_CANCELLED_QUESTION, READ_JOB + OWNED_REGISTRATION];
    const [, , snapshot] = await db.batch(statements.map((sql) => db.prepare(sql).bind(input.test_question_id, owner)));
    return jobResponse(snapshot.results[0]);
  } catch {
    return jsonResponse(503, { status: "queue_unavailable" });
  }
}

export async function readWorkerJob(db, worker, input) {
  if (!isScopedWorker(worker)) return jsonResponse(401, { status: "unauthorized" });
  if (!hasSingleId(input, "job_id")) return jsonResponse(400, { status: "invalid_arguments" });

  try {
    const job = await db.prepare(READ_JOB + OWNED_CLAIM).bind(...workerJobBinding(input.job_id, worker)).first();
    return jobResponse(job);
  } catch {
    return jsonResponse(503, { status: "queue_unavailable" });
  }
}
