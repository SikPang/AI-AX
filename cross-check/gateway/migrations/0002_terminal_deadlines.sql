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
