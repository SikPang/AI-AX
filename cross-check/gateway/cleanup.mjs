import { DB_NOW_MS, METADATA_TTL_MS } from "./contracts.mjs";

const CLEANUP_STATEMENTS = [
  `UPDATE jobs SET state = 'expired', finished_at = claim_by
   WHERE state = 'queued' AND claim_by <= ${DB_NOW_MS}`,
  `UPDATE jobs SET state = 'timed_out', finished_at = deadline_at
   WHERE state = 'claimed' AND deadline_at <= ${DB_NOW_MS}`,
  // A consumed registration can outlive its registration TTL until its claim
  // handoff. Only clear orphaned expired questions and terminal Job inputs.
  `UPDATE question_registrations SET question_ciphertext = NULL
   WHERE question_ciphertext IS NOT NULL AND (
     (expires_at <= ${DB_NOW_MS} AND NOT EXISTS (SELECT 1 FROM jobs WHERE registration_id = question_registrations.id))
     OR EXISTS (SELECT 1 FROM jobs WHERE registration_id = question_registrations.id AND finished_at IS NOT NULL)
   )`,
  `UPDATE job_results SET result_ciphertext = NULL
   WHERE result_ciphertext IS NOT NULL AND result_expires_at <= ${DB_NOW_MS}`,
  // Deletion cascades to result receipts after the Job guard sees no question.
  `DELETE FROM jobs WHERE metadata_expires_at <= ${DB_NOW_MS}`,
  `DELETE FROM question_registrations
   WHERE expires_at <= ${DB_NOW_MS} - ${METADATA_TTL_MS}
     AND NOT EXISTS (SELECT 1 FROM jobs WHERE registration_id = question_registrations.id)`,
];

export async function cleanupExpiredData(db) {
  await db.batch(CLEANUP_STATEMENTS.map((sql) => db.prepare(sql)));
}
