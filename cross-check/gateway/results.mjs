import { validResult } from "./completion-contract.mjs";
import { DB_NOW_MS, isAuthenticatedId, isWireUuid } from "./contracts.mjs";
import { importResultKey, openResult } from "./result-cipher.mjs";

const METADATA_TTL_MS = 24 * 60 * 60 * 1000;

// Finished jobs use the schema's retention deadline. For an overdue queued or
// claimed job, hide its metadata 24 hours after its deadline even before cleanup.
const FIND_OWNED_JOB = `
    WITH clock(now_ms) AS (SELECT ${DB_NOW_MS})
    SELECT j.id, j.state, j.queued_at, j.claim_by, j.claimed_at, j.deadline_at,
           clock.now_ms AS observed_at, saved.execution_id, saved.outcome, saved.committed_at,
           saved.worker_started_at, saved.worker_finished_at, saved.worker_elapsed_ms,
           CASE WHEN saved.result_expires_at > clock.now_ms AND saved.result_ciphertext IS NOT NULL
                THEN 1 ELSE 0 END AS result_available,
           CASE WHEN ?3 = 1 AND saved.result_expires_at > clock.now_ms
                THEN saved.result_ciphertext END AS result_ciphertext
    FROM jobs AS j
    JOIN question_registrations AS r
      ON r.id = j.registration_id AND r.owner_id = j.owner_id AND r.provider = j.provider
    LEFT JOIN job_results AS saved ON saved.job_id = j.id AND saved.claim_id = j.claim_id
    CROSS JOIN clock
    WHERE r.id = ?1 AND r.owner_id = ?2 AND clock.now_ms < coalesce(
        j.metadata_expires_at,
        CASE j.state WHEN 'queued' THEN j.claim_by WHEN 'claimed' THEN j.deadline_at END + ?4
    )`;

const utc = (milliseconds) => new Date(milliseconds).toISOString();

function jobTimes(job) {
  return {
    job_id: job.id,
    queued_at: utc(job.queued_at),
    ...(job.claimed_at === null ? {} : { claimed_at: utc(job.claimed_at) }),
  };
}

function resultStatus(job) {
  if (!job) return { status: "job_not_found" };
  switch (job.state) {
    case "queued":
      return { status: job.observed_at < job.claim_by ? "queued" : "worker_unavailable", ...jobTimes(job) };
    case "claimed":
      return { status: job.observed_at < job.deadline_at ? "claimed" : "worker_timeout", ...jobTimes(job) };
    case "expired":
      return { status: "worker_unavailable", ...jobTimes(job) };
    case "timed_out":
      return { status: "worker_timeout", ...jobTimes(job) };
    case "cancelled":
      return { status: "request_closed", ...jobTimes(job) };
    case "completed":
      if (!isWireUuid(job.execution_id)) return { status: "queue_unavailable" };
      return job.result_available === 1 ? null : { status: "result_expired", ...jobTimes(job) };
    default:
      return { status: "queue_unavailable" };
  }
}

/**
 * Supply the primary D1 binding and the authenticated user ID from the trusted
 * adapter. Returns the payload for MCP structuredContent. Retention cleanup
 * owns deletion; this service only reads and enforces visibility deadlines.
 */
export function createResultService({ db, resultEncryptionKey }) {
  let resultKey;

  async function readRegisteredResult(authenticatedUserId, args) {
    if (!isAuthenticatedId(authenticatedUserId)) return { status: "chat_user_required" };
    if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length !== 1 ||
        !Object.hasOwn(args, "test_question_id") || !isWireUuid(args.test_question_id)) {
      return { status: "invalid_arguments" };
    }
    const registrationId = args.test_question_id;
    const findOwnedJob = (includeCiphertext) => db.prepare(FIND_OWNED_JOB).bind(
      registrationId, authenticatedUserId, Number(includeCiphertext), METADATA_TTL_MS,
    ).first();

    try {
      const job = await findOwnedJob(true);
      const status = resultStatus(job);
      if (status) return status;

      const key = await (resultKey ??= importResultKey(resultEncryptionKey));
      const result = await openResult(key, job.id, job.execution_id, job.result_ciphertext);
      if (!validResult(result) || result.status !== job.outcome) return { status: "queue_unavailable" };

      // Decryption can cross either TTL or race with ciphertext cleanup. Check
      // the same receipt again using the DB clock without fetching its ciphertext.
      const current = await findOwnedJob(false);
      if (!current || current.id !== job.id || current.execution_id !== job.execution_id) {
        return { status: "job_not_found" };
      }
      const currentStatus = resultStatus(current);
      if (currentStatus) return currentStatus;

      return {
        ...result,
        ...jobTimes(current),
        execution_id: current.execution_id,
        worker_started_at: current.worker_started_at,
        worker_finished_at: current.worker_finished_at,
        worker_elapsed_ms: current.worker_elapsed_ms,
        completed_at: utc(current.committed_at),
      };
    } catch {
      return { status: "queue_unavailable" };
    }
  }

  return { readRegisteredResult };
}
