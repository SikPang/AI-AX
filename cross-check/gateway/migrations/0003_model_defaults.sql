-- SQLite cannot edit a table CHECK in place. Copy all rows with foreign keys
-- enabled before replacing the related tables, preserving IDs and timestamps.
-- Install write guards after copying so existing terminal rows are preserved.
CREATE TABLE question_registrations_next (
    id TEXT PRIMARY KEY NOT NULL CHECK (
        length(CAST(id AS BLOB)) = 36
        AND id GLOB '????????-????-????-????-????????????'
        AND length(replace(id, '-', '')) = 32
        AND replace(id, '-', '') NOT GLOB '*[^0-9a-f]*'
    ),
    owner_id TEXT NOT NULL CHECK (length(trim(owner_id)) > 0),
    -- Store only the registered question's encrypted bytes in a text envelope.
    question_ciphertext TEXT CHECK (length(question_ciphertext) > 0),
    provider TEXT NOT NULL CHECK (provider IN ('gpt', 'claude')),
    model TEXT NOT NULL,
    reasoning_effort TEXT NOT NULL CHECK (reasoning_effort IN ('low', 'medium', 'high', 'xhigh', 'max')),
    web_search INTEGER NOT NULL CHECK (web_search IN (0, 1)),
    registered_at INTEGER NOT NULL CHECK (registered_at >= 0),
    expires_at INTEGER GENERATED ALWAYS AS (registered_at + 900000) VIRTUAL,
    CHECK ((provider = 'gpt' AND model IN ('gpt-6.1-sol', 'gpt-6.2-sol'))
        OR (provider = 'claude' AND model IN ('claude-sonnet-5-5', 'claude-sonnet-5-6'))),
    UNIQUE (id, owner_id, provider)
) STRICT;

--> statement-breakpoint
CREATE TABLE jobs_next (
    id TEXT PRIMARY KEY NOT NULL CHECK (
        length(CAST(id AS BLOB)) = 36
        AND id GLOB '????????-????-????-????-????????????'
        AND length(replace(id, '-', '')) = 32
        AND replace(id, '-', '') NOT GLOB '*[^0-9a-f]*'
    ),
    -- The unique reference represents consumption of the registration.
    registration_id TEXT NOT NULL UNIQUE,
    owner_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'queued' CHECK (
        state IN ('queued', 'claimed', 'completed', 'expired', 'timed_out', 'cancelled')
    ),
    queued_at INTEGER NOT NULL CHECK (queued_at >= 0),
    claim_by INTEGER NOT NULL CHECK (claim_by - queued_at BETWEEN 1 AND 12000),
    -- Allows up to 90 seconds of inference plus 15 seconds for result delivery.
    deadline_at INTEGER NOT NULL CHECK (deadline_at - claim_by BETWEEN 1 AND 105000),
    claim_id TEXT UNIQUE CHECK (
        length(CAST(claim_id AS BLOB)) = 36
        AND claim_id GLOB '????????-????-????-????-????????????'
        AND length(replace(claim_id, '-', '')) = 32
        AND replace(claim_id, '-', '') NOT GLOB '*[^0-9a-f]*'
    ),
    -- The authenticated worker's stable identifier, never its credential.
    claim_worker_id TEXT CHECK (length(trim(claim_worker_id)) > 0),
    claimed_at INTEGER CHECK (claimed_at >= queued_at AND claimed_at < claim_by),
    finished_at INTEGER CHECK (finished_at >= queued_at),
    metadata_expires_at INTEGER GENERATED ALWAYS AS (finished_at + 86400000) VIRTUAL,
    CHECK ((claim_id IS NULL) = (claim_worker_id IS NULL)
        AND (claim_id IS NULL) = (claimed_at IS NULL)),
    CHECK (state NOT IN ('queued', 'expired') OR claim_id IS NULL),
    CHECK (state NOT IN ('claimed', 'completed', 'timed_out') OR claim_id IS NOT NULL),
    CHECK ((state IN ('queued', 'claimed')) = (finished_at IS NULL)),
    CHECK (claimed_at IS NULL OR finished_at >= claimed_at OR finished_at IS NULL),
    CHECK (state <> 'completed' OR finished_at < deadline_at),
    CHECK (state <> 'expired' OR finished_at >= claim_by),
    CHECK (state <> 'timed_out' OR finished_at >= deadline_at),
    FOREIGN KEY (registration_id, owner_id, provider)
        REFERENCES question_registrations_next (id, owner_id, provider) ON DELETE RESTRICT,
    UNIQUE (id, claim_id)
) STRICT;

--> statement-breakpoint
CREATE TABLE job_results_next (
    job_id TEXT PRIMARY KEY NOT NULL,
    claim_id TEXT NOT NULL,
    execution_id TEXT NOT NULL UNIQUE CHECK (
        length(CAST(execution_id AS BLOB)) = 36
        AND execution_id GLOB '????????-????-????-????-????????????'
        AND length(replace(execution_id, '-', '')) = 32
        AND replace(execution_id, '-', '') NOT GLOB '*[^0-9a-f]*'
    ),
    -- Day 7 result statuses, including the wire-level invalid/oversized results.
    outcome TEXT NOT NULL CHECK (outcome IN (
        'b_complete', 'timeout', 'authentication_failed', 'usage_limit', 'billing_blocked',
        'model_call_failed', 'incomplete_response', 'unsupported_model', 'unsupported_effort',
        'model_mismatch', 'reasoning_effort_mismatch', 'web_search_failed',
        'response_too_large', 'invalid_job'
    )),
    result_ciphertext TEXT CHECK (length(result_ciphertext) > 0),
    committed_at INTEGER NOT NULL CHECK (committed_at >= 0),
    result_expires_at INTEGER GENERATED ALWAYS AS (committed_at + 600000) VIRTUAL,
    worker_started_at TEXT NOT NULL CHECK (
        strftime('%Y-%m-%dT%H:%M:%fZ', worker_started_at, '+0 seconds') IS worker_started_at
    ),
    worker_finished_at TEXT NOT NULL CHECK (
        strftime('%Y-%m-%dT%H:%M:%fZ', worker_finished_at, '+0 seconds') IS worker_finished_at
    ),
    worker_elapsed_ms INTEGER NOT NULL CHECK (worker_elapsed_ms BETWEEN 0 AND 150000),
    FOREIGN KEY (job_id, claim_id) REFERENCES jobs_next (id, claim_id) ON DELETE CASCADE
) STRICT;

--> statement-breakpoint
INSERT INTO question_registrations_next (
    id, owner_id, question_ciphertext, provider, model, reasoning_effort, web_search, registered_at
)
SELECT id, owner_id, question_ciphertext, provider, model, reasoning_effort, web_search, registered_at
FROM question_registrations;

--> statement-breakpoint
INSERT INTO jobs_next (
    id, registration_id, owner_id, provider, state, queued_at, claim_by, deadline_at,
    claim_id, claim_worker_id, claimed_at, finished_at
)
SELECT id, registration_id, owner_id, provider, state, queued_at, claim_by, deadline_at,
    claim_id, claim_worker_id, claimed_at, finished_at
FROM jobs;

--> statement-breakpoint
INSERT INTO job_results_next (
    job_id, claim_id, execution_id, outcome, result_ciphertext, committed_at,
    worker_started_at, worker_finished_at, worker_elapsed_ms
)
SELECT job_id, claim_id, execution_id, outcome, result_ciphertext, committed_at,
    worker_started_at, worker_finished_at, worker_elapsed_ms
FROM job_results;

--> statement-breakpoint
DROP TABLE job_results;

--> statement-breakpoint
DROP TABLE jobs;

--> statement-breakpoint
DROP TABLE question_registrations;

--> statement-breakpoint
ALTER TABLE question_registrations_next RENAME TO question_registrations;

--> statement-breakpoint
ALTER TABLE jobs_next RENAME TO jobs;

--> statement-breakpoint
ALTER TABLE job_results_next RENAME TO job_results;

--> statement-breakpoint
CREATE INDEX question_registrations_expiry ON question_registrations (expires_at);
--> statement-breakpoint
CREATE INDEX jobs_queue ON jobs (provider, queued_at, id) WHERE state = 'queued';
--> statement-breakpoint
CREATE INDEX jobs_pickup_expiry ON jobs (claim_by) WHERE state = 'queued';
--> statement-breakpoint
CREATE INDEX jobs_execution_expiry ON jobs (deadline_at) WHERE state = 'claimed';
--> statement-breakpoint
CREATE INDEX jobs_metadata_expiry ON jobs (metadata_expires_at) WHERE metadata_expires_at IS NOT NULL;
--> statement-breakpoint
CREATE INDEX job_results_payload_expiry ON job_results (result_expires_at)
    WHERE result_ciphertext IS NOT NULL;

--> statement-breakpoint
CREATE TRIGGER registrations_require_question
BEFORE INSERT ON question_registrations
BEGIN
    SELECT RAISE(ABORT, 'registration requires a question ciphertext')
        WHERE NEW.question_ciphertext IS NULL;
    SELECT RAISE(ABORT, 'registration already exists')
        WHERE EXISTS (SELECT 1 FROM question_registrations WHERE id = NEW.id);
END;

-- Retain registration metadata for lookup, with only one-way payload removal.
--> statement-breakpoint
CREATE TRIGGER registrations_guard_update
BEFORE UPDATE ON question_registrations
WHEN NEW.id IS NOT OLD.id OR NEW.owner_id IS NOT OLD.owner_id
    OR NEW.provider IS NOT OLD.provider OR NEW.model IS NOT OLD.model
    OR NEW.reasoning_effort IS NOT OLD.reasoning_effort OR NEW.web_search IS NOT OLD.web_search
    OR NEW.registered_at IS NOT OLD.registered_at
    OR (NEW.question_ciphertext IS NOT NULL AND NEW.question_ciphertext IS NOT OLD.question_ciphertext)
BEGIN
    SELECT RAISE(ABORT, 'registration metadata is immutable; only payload removal is allowed');
END;

--> statement-breakpoint
CREATE TRIGGER jobs_require_active_registration
BEFORE INSERT ON jobs
BEGIN
    SELECT RAISE(ABORT, 'new job requires an active registration with matching owner and provider')
    WHERE NEW.state <> 'queued' OR NOT EXISTS (
        SELECT 1 FROM question_registrations
        WHERE id = NEW.registration_id AND owner_id = NEW.owner_id AND provider = NEW.provider
          AND question_ciphertext IS NOT NULL
          AND registered_at <= NEW.queued_at AND NEW.queued_at < expires_at
    );
    SELECT RAISE(ABORT, 'job id or registration already used')
        WHERE EXISTS (SELECT 1 FROM jobs WHERE id = NEW.id OR registration_id = NEW.registration_id);
END;

--> statement-breakpoint
CREATE TRIGGER jobs_guard_update
BEFORE UPDATE ON jobs
WHEN NEW.id IS NOT OLD.id OR NEW.registration_id IS NOT OLD.registration_id
    OR NEW.owner_id IS NOT OLD.owner_id OR NEW.provider IS NOT OLD.provider
    OR NEW.queued_at IS NOT OLD.queued_at OR NEW.claim_by IS NOT OLD.claim_by
    OR NEW.deadline_at IS NOT OLD.deadline_at
    OR (OLD.claim_id IS NOT NULL AND (
        NEW.claim_id IS NOT OLD.claim_id OR NEW.claim_worker_id IS NOT OLD.claim_worker_id
        OR NEW.claimed_at IS NOT OLD.claimed_at
    ))
    OR NOT (
        (OLD.state = 'queued' AND (NEW.state = 'claimed' OR (
            NEW.state IN ('expired', 'cancelled') AND NEW.claim_id IS NULL
        )))
        OR (OLD.state = 'claimed' AND NEW.state IN ('completed', 'timed_out', 'cancelled'))
    )
    OR (NEW.state = 'claimed' AND NOT EXISTS (
        SELECT 1 FROM question_registrations
        WHERE id = NEW.registration_id AND question_ciphertext IS NOT NULL
    ))
    OR (NEW.claim_id IS NOT OLD.claim_id AND EXISTS (
        SELECT 1 FROM jobs WHERE claim_id = NEW.claim_id
    ))
    OR (NEW.state = 'completed' AND NOT EXISTS (
        SELECT 1 FROM job_results
        WHERE job_id = NEW.id AND claim_id = NEW.claim_id AND committed_at = NEW.finished_at
    ))
BEGIN
    SELECT RAISE(ABORT, 'invalid job state transition or identity change');
END;

--> statement-breakpoint
CREATE TRIGGER jobs_guard_delete
BEFORE DELETE ON jobs
WHEN OLD.finished_at IS NULL OR EXISTS (
    SELECT 1 FROM question_registrations
    WHERE id = OLD.registration_id AND question_ciphertext IS NOT NULL
)
BEGIN
    SELECT RAISE(ABORT, 'job must be terminal with its question payload removed');
END;

--> statement-breakpoint
CREATE TRIGGER job_results_require_live_claim
BEFORE INSERT ON job_results
BEGIN
    SELECT RAISE(ABORT, 'result requires a matching live claim and result ciphertext')
    WHERE NEW.result_ciphertext IS NULL OR NOT EXISTS (
        SELECT 1 FROM jobs
        WHERE id = NEW.job_id AND claim_id = NEW.claim_id AND state = 'claimed'
          AND claimed_at <= NEW.committed_at AND NEW.committed_at < deadline_at
    );
    SELECT RAISE(ABORT, 'execution id already used')
        WHERE EXISTS (SELECT 1 FROM job_results WHERE execution_id = NEW.execution_id);
END;

-- A successful or failed Provider outcome commits together with job completion.
--> statement-breakpoint
CREATE TRIGGER job_results_complete_job
AFTER INSERT ON job_results
BEGIN
    UPDATE jobs SET state = 'completed', finished_at = NEW.committed_at WHERE id = NEW.job_id;
END;

--> statement-breakpoint
CREATE TRIGGER job_results_guard_update
BEFORE UPDATE ON job_results
WHEN NEW.job_id IS NOT OLD.job_id OR NEW.claim_id IS NOT OLD.claim_id
    OR NEW.execution_id IS NOT OLD.execution_id OR NEW.outcome IS NOT OLD.outcome
    OR NEW.committed_at IS NOT OLD.committed_at OR NEW.worker_started_at IS NOT OLD.worker_started_at
    OR NEW.worker_finished_at IS NOT OLD.worker_finished_at OR NEW.worker_elapsed_ms IS NOT OLD.worker_elapsed_ms
    OR (NEW.result_ciphertext IS NOT NULL AND NEW.result_ciphertext IS NOT OLD.result_ciphertext)
BEGIN
    SELECT RAISE(ABORT, 'result metadata is immutable; only payload removal is allowed');
END;

-- Expire result ciphertext separately and remove its receipt with job metadata.
--> statement-breakpoint
CREATE TRIGGER job_results_keep_receipt
BEFORE DELETE ON job_results
WHEN EXISTS (SELECT 1 FROM jobs WHERE id = OLD.job_id)
BEGIN
    SELECT RAISE(ABORT, 'remove the job to delete its result receipt');
END;

--> statement-breakpoint
-- Enforce the same terminal deadlines as the Gateway even when a write uses SQL
-- directly. Cleanup after a delay must never start a new retention window.
CREATE TRIGGER jobs_guard_terminal_deadlines
BEFORE UPDATE OF state ON jobs
WHEN (NEW.state = 'expired' AND NEW.finished_at IS NOT NEW.claim_by)
    OR (NEW.state = 'timed_out' AND NEW.finished_at IS NOT NEW.deadline_at)
    OR (NEW.state = 'cancelled' AND NEW.finished_at >=
        CASE OLD.state WHEN 'queued' THEN OLD.claim_by ELSE OLD.deadline_at END)
BEGIN
    SELECT RAISE(ABORT, 'terminal Job transition violates its deadline');
END;
