import json
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import UTC, datetime
from pathlib import Path
from threading import Barrier
from uuid import uuid4

import httpx
import pytest

from app.domain.enums import Provider, ProviderErrorCode
from app.domain.models import JobCompletion, ProviderResult
from app.infrastructure.queue import QueueClient

MIGRATIONS = Path(__file__).resolve().parents[1] / "gateway/migrations"
SCHEMA = "\n".join(
    path.read_text(encoding="utf-8") for path in sorted(MIGRATIONS.glob("*.sql"))
)
NOW = 1_800_000_000_000
OWNER = "owner-1"
CLAIMANT = "worker-1"
QUESTION = " 원문 질문\r\n😀 "
QUESTION_PAYLOAD = "question-envelope-fixture"
RESULT_PAYLOAD = "result-envelope-fixture"
STARTED = "2027-01-15T08:00:00.123Z"
FINISHED = "2027-01-15T08:00:01.234Z"


def connect(path):
    db = sqlite3.connect(path, isolation_level=None)
    db.execute("PRAGMA foreign_keys = ON")
    db.row_factory = sqlite3.Row
    return db


@pytest.fixture
def db():
    with closing(connect(":memory:")) as connection:
        connection.executescript(SCHEMA)
        yield connection


def register(db, *, provider="gpt", **changes):
    values = {
        "id": str(uuid4()),
        "owner_id": OWNER,
        "question_ciphertext": QUESTION_PAYLOAD,
        "provider": provider,
        "model": {"gpt": "gpt-6.1-sol", "claude": "claude-sonnet-5-5"}[provider],
        "reasoning_effort": "medium",
        "web_search": 0,
        "registered_at": NOW,
    } | changes
    db.execute(
        """INSERT INTO question_registrations (
            id, owner_id, question_ciphertext, provider, model, reasoning_effort,
            web_search, registered_at
        ) VALUES (:id, :owner_id, :question_ciphertext, :provider, :model, :reasoning_effort,
                  :web_search, :registered_at)""",
        values,
    )
    return values["id"]


def queue_job(db, registration_id, *, queued_at=NOW, **changes):
    values = {
        "id": str(uuid4()),
        "registration_id": registration_id,
        "owner_id": OWNER,
        "provider": "gpt",
        "queued_at": queued_at,
        "claim_by": queued_at + 12_000,
        "deadline_at": queued_at + 117_000,
    } | changes
    db.execute(
        """INSERT INTO jobs (id, registration_id, owner_id, provider, queued_at, claim_by, deadline_at)
           VALUES (:id, :registration_id, :owner_id, :provider, :queued_at, :claim_by, :deadline_at)""",
        values,
    )
    return values["id"]


def claim_job(db, *, provider="gpt", worker_id=CLAIMANT, at=NOW + 100, claim_id=None):
    return db.execute(
        """UPDATE jobs SET state='claimed', claim_id=:claim_id, claim_worker_id=:worker, claimed_at=:now
           WHERE id = (
               SELECT id FROM jobs WHERE state='queued' AND provider=:provider AND claim_by > :now
               ORDER BY queued_at, id LIMIT 1
           ) AND state='queued'
           RETURNING *""",
        {
            "now": at,
            "worker": worker_id,
            "provider": provider,
            "claim_id": claim_id or str(uuid4()),
        },
    ).fetchone()


def save_result(db, claim, *, worker_id=CLAIMANT, **changes):
    values = {
        "job_id": claim["id"],
        "claim_id": claim["claim_id"],
        "execution_id": str(uuid4()),
        "outcome": "b_complete",
        "result_ciphertext": RESULT_PAYLOAD,
        "committed_at": NOW + 2_000,
        "worker_started_at": STARTED,
        "worker_finished_at": FINISHED,
        "worker_elapsed_ms": 1_111,
        "worker_id": worker_id,
    } | changes
    return db.execute(
        """INSERT INTO job_results (
               job_id, claim_id, execution_id, outcome, result_ciphertext, committed_at,
               worker_started_at, worker_finished_at, worker_elapsed_ms
           ) SELECT id, :claim_id, :execution_id, :outcome, :result_ciphertext, :committed_at,
                    :worker_started_at, :worker_finished_at, :worker_elapsed_ms
             FROM jobs WHERE id=:job_id AND claim_worker_id=:worker_id AND state='claimed'
           RETURNING execution_id""",
        values,
    ).fetchone()


def test_gateway_schema_has_only_registered_input_jobs_and_results(db):
    assert db.execute("PRAGMA foreign_keys").fetchone()[0] == 1
    tables = {
        row["name"]: row["strict"]
        for row in db.execute("PRAGMA table_list")
        if not row["name"].startswith("sqlite_")
    }
    assert tables == {"question_registrations": 1, "jobs": 1, "job_results": 1}
    for table in tables:
        columns = {row["name"] for row in db.execute(f"PRAGMA table_xinfo({table})")}
        assert (
            not {"initial_answer", "draft", "context", "worker_token", "payload"}
            & columns
        )
    assert not db.execute("PRAGMA foreign_key_check").fetchall()


def test_model_and_budget_migrations_preserve_existing_queue_and_completion_rows():
    with closing(connect(":memory:")) as db:
        for name in ("0001_initial", "0002_terminal_deadlines"):
            db.executescript((MIGRATIONS / f"{name}.sql").read_text(encoding="utf-8"))

        completed_registration = register(db)
        completed_job = queue_job(db, completed_registration)
        execution = save_result(db, claim_job(db))
        db.execute(
            "UPDATE question_registrations SET question_ciphertext = NULL WHERE id = ?",
            (completed_registration,),
        )
        db.execute(
            "UPDATE job_results SET result_ciphertext = NULL WHERE job_id = ?",
            (completed_job,),
        )
        queue_job(db, register(db))
        queue_job(db, register(db, provider="claude"), provider="claude")
        assert claim_job(db, provider="claude")["state"] == "claimed"

        def snapshot():
            return [
                db.execute(f"SELECT * FROM {table} ORDER BY 1").fetchall()
                for table in ("question_registrations", "jobs", "job_results")
            ]

        previous = snapshot()
        for name in ("0003_model_defaults", "0004_execution_budget"):
            migration = (MIGRATIONS / f"{name}.sql").read_text(encoding="utf-8")
            db.executescript("BEGIN;\n" + migration + "\nCOMMIT;")
            assert snapshot() == previous
            assert not db.execute("PRAGMA foreign_key_check").fetchall()
        with pytest.raises(sqlite3.IntegrityError, match="remove the job"):
            db.execute(
                "DELETE FROM job_results WHERE execution_id = ?",
                (execution["execution_id"],),
            )

        for provider, model in (
            ("gpt", "gpt-6.2-sol"),
            ("claude", "claude-sonnet-5-6"),
        ):
            registration = register(
                db, provider=provider, model=model, reasoning_effort="high"
            )
            queue_job(db, registration, provider=provider)
        with pytest.raises(sqlite3.IntegrityError):
            register(db, provider="claude", model="gpt-6.2-sol")


@pytest.mark.parametrize(
    ("query", "index"),
    [
        (
            "SELECT id FROM question_registrations WHERE expires_at <= ?",
            "question_registrations_expiry",
        ),
        (
            "SELECT id FROM jobs WHERE state='queued' AND provider=? ORDER BY queued_at, id",
            "jobs_queue",
        ),
        (
            "SELECT id FROM jobs WHERE state='queued' AND claim_by <= ?",
            "jobs_pickup_expiry",
        ),
        (
            "SELECT id FROM jobs WHERE state='claimed' AND deadline_at <= ?",
            "jobs_execution_expiry",
        ),
        ("SELECT id FROM jobs WHERE metadata_expires_at <= ?", "jobs_metadata_expiry"),
        (
            "SELECT job_id FROM job_results WHERE result_ciphertext IS NOT NULL AND result_expires_at <= ?",
            "job_results_payload_expiry",
        ),
    ],
)
def test_queue_and_retention_queries_use_indexes(db, query, index):
    plan = db.execute(f"EXPLAIN QUERY PLAN {query}", (NOW,)).fetchall()
    assert any(index in row["detail"] for row in plan)


@pytest.mark.parametrize(
    "changes",
    [
        {"id": "malformed-id"},
        {"id": "00000000-0000-0000-0000-000000000000\x00suffix"},
        {"owner_id": " "},
        {"question_ciphertext": None},
        {"question_ciphertext": ""},
        {"model": "claude-sonnet-5-5"},
        {"web_search": 2},
        {"reasoning_effort": "extreme"},
    ],
)
def test_registration_requires_valid_owner_input_and_options(db, changes):
    with pytest.raises(sqlite3.IntegrityError):
        register(db, **changes)


def test_registration_metadata_immutable_and_cannot_be_replaced(db):
    registration_id = register(db)
    with pytest.raises(sqlite3.IntegrityError, match="immutable"):
        db.execute(
            "UPDATE question_registrations SET owner_id='other' WHERE id=?",
            (registration_id,),
        )
    with pytest.raises(sqlite3.IntegrityError, match="registration already exists"):
        db.execute(
            "INSERT OR REPLACE INTO question_registrations SELECT id, 'other', question_ciphertext, provider, model, reasoning_effort, web_search, registered_at FROM question_registrations WHERE id=?",
            (registration_id,),
        )
    row = db.execute(
        "SELECT owner_id, expires_at FROM question_registrations"
    ).fetchone()
    assert tuple(row) == (OWNER, NOW + 900_000)


@pytest.mark.parametrize(
    ("changes", "error"),
    [
        ({"owner_id": "other"}, "active registration"),
        ({"provider": "claude"}, "active registration"),
        ({"queued_at": NOW + 900_000}, "active registration"),
        ({"queued_at": NOW - 1}, "active registration"),
        ({"claim_by": NOW + 12_001}, "CHECK constraint failed"),
        ({"deadline_at": NOW + 1_227_001}, "CHECK constraint failed"),
    ],
)
def test_job_requires_matching_active_registration_and_bounded_deadline(
    db, changes, error
):
    with pytest.raises(sqlite3.IntegrityError, match=error):
        queue_job(db, register(db), **changes)


def test_concurrent_job_creation_and_claim_each_have_one_winner(tmp_path):
    path = tmp_path / "gateway.sqlite"
    with closing(connect(path)) as connection:
        connection.executescript(SCHEMA)
        registration_id = register(connection)

    def race(operation):
        ready = Barrier(2)

        def contender(index):
            with closing(connect(path)) as connection:
                ready.wait(timeout=5)
                return operation(connection, index)

        with ThreadPoolExecutor(max_workers=2) as pool:
            return list(pool.map(contender, (1, 2)))

    def create(connection, _index):
        try:
            return queue_job(connection, registration_id)
        except sqlite3.IntegrityError as error:
            assert "already used" in str(error)
            return None

    [job_id] = [created for created in race(create) if created is not None]
    [claimed] = [
        job
        for job in race(
            lambda connection, index: claim_job(connection, worker_id=f"worker-{index}")
        )
        if job is not None
    ]
    assert claimed["id"] == job_id
    with closing(connect(path)) as connection:
        assert claim_job(connection) is None
        assert connection.execute("SELECT count(*) FROM jobs").fetchone()[0] == 1
        with pytest.raises(sqlite3.IntegrityError, match="already used"):
            connection.execute(
                """INSERT OR REPLACE INTO jobs
                       (id, registration_id, owner_id, provider, queued_at, claim_by, deadline_at)
                   SELECT ?, registration_id, owner_id, provider, queued_at, claim_by, deadline_at FROM jobs""",
                (str(uuid4()),),
            )


def test_claim_after_registration_expiry_uses_already_consumed_question(db):
    registration_id = register(db)
    job_id = queue_job(db, registration_id, queued_at=NOW + 899_999)
    claim = claim_job(db, at=NOW + 900_000)
    assert claim["id"] == job_id
    stored = db.execute(
        "SELECT question_ciphertext FROM question_registrations"
    ).fetchone()
    assert stored["question_ciphertext"] == QUESTION_PAYLOAD


def test_only_claimant_commits_once_and_execution_id_cannot_be_reused(db):
    first = queue_job(db, register(db))
    claim = claim_job(db)
    assert claim["id"] == first and claim["claim_worker_id"] == CLAIMANT
    second = queue_job(db, register(db))
    assert save_result(db, claim, worker_id="other-worker") is None
    with pytest.raises(sqlite3.IntegrityError, match="matching live claim"):
        save_result(db, claim, claim_id=str(uuid4()))
    with pytest.raises(sqlite3.IntegrityError, match="transition"):
        db.execute(
            "UPDATE jobs SET state='completed', finished_at=? WHERE id=?",
            (NOW + 2_000, first),
        )
    with pytest.raises(sqlite3.IntegrityError, match="transition"):
        db.execute(
            "UPDATE jobs SET claim_worker_id='other-worker' WHERE id=?", (first,)
        )

    execution = save_result(db, claim)["execution_id"]
    assert save_result(db, claim, execution_id=execution) is None
    assert save_result(db, claim, execution_id=str(uuid4())) is None
    second_claim = claim_job(db)
    assert second_claim["id"] == second
    with pytest.raises(sqlite3.IntegrityError, match="execution id already used"):
        save_result(db, second_claim, execution_id=execution)
    assert (
        db.execute("SELECT state FROM jobs WHERE id=?", (second,)).fetchone()[0]
        == "claimed"
    )
    assert db.execute("SELECT count(*) FROM job_results").fetchone()[0] == 1


@pytest.mark.parametrize(
    "outcome", ["b_complete", *ProviderErrorCode, "response_too_large", "invalid_job"]
)
def test_wire_result_outcome_is_separate_from_completed_state(db, outcome):
    job_id = queue_job(db, register(db))
    claim = claim_job(db)
    save_result(db, claim, outcome=outcome)
    stored = db.execute(
        "SELECT state, outcome FROM jobs JOIN job_results ON job_id=id WHERE id=?",
        (job_id,),
    )
    assert tuple(stored.fetchone()) == ("completed", outcome)
    with pytest.raises(sqlite3.IntegrityError, match="transition"):
        db.execute("UPDATE jobs SET state='cancelled' WHERE id=?", (job_id,))


@pytest.mark.parametrize(
    "changes",
    [
        {"outcome": "completed"},
        {"committed_at": NOW + 99},
        {"committed_at": NOW + 117_000},
        {"execution_id": "12345678123412341234123456789123"},
        {"result_ciphertext": None},
        {"worker_started_at": "2027-02-30T08:00:00.000Z"},
        {"worker_finished_at": "2027-01-15T08:00:00Z"},
        {"worker_elapsed_ms": -1},
        {"worker_elapsed_ms": 1_227_001},
    ],
)
def test_invalid_or_late_receipt_does_not_mark_job_completed(db, changes):
    queue_job(db, register(db))
    claim = claim_job(db)
    with pytest.raises(sqlite3.IntegrityError):
        save_result(db, claim, **changes)
    assert db.execute("SELECT state FROM jobs").fetchone()[0] == "claimed"
    assert db.execute("SELECT count(*) FROM job_results").fetchone()[0] == 0


def test_receipt_uses_elapsed_time_even_if_worker_wall_clock_moves_back(db):
    queue_job(db, register(db))
    claim = claim_job(db)
    assert save_result(
        db, claim, worker_started_at=FINISHED, worker_finished_at=STARTED
    )
    assert (
        db.execute("SELECT worker_elapsed_ms FROM job_results").fetchone()[0] == 1_111
    )


@pytest.mark.parametrize(
    ("state", "claimed", "final_time"),
    [
        ("expired", False, NOW + 12_000),
        ("cancelled", False, NOW + 3_000),
        ("timed_out", True, NOW + 117_000),
        ("cancelled", True, NOW + 3_000),
    ],
)
def test_terminal_jobs_cannot_be_requeued_or_completed(db, state, claimed, final_time):
    job_id = queue_job(db, register(db))
    claim = claim_job(db) if claimed else None
    db.execute(
        "UPDATE jobs SET state=?, finished_at=? WHERE id=?", (state, final_time, job_id)
    )
    assert claim_job(db, at=final_time) is None
    with pytest.raises(sqlite3.IntegrityError, match="transition"):
        db.execute(
            "UPDATE jobs SET state='queued', finished_at=NULL WHERE id=?", (job_id,)
        )
    if claim is not None:
        assert save_result(db, claim) is None
    assert not db.execute("SELECT * FROM job_results").fetchall()


def test_job_retention_cannot_reopen_registration(db):
    registration_id = register(db)
    job_id = queue_job(db, registration_id)
    delete_job = "DELETE FROM jobs WHERE id=?"
    with pytest.raises(sqlite3.IntegrityError, match="terminal"):
        db.execute(delete_job, (job_id,))
    db.execute(
        "UPDATE jobs SET state='cancelled', finished_at=? WHERE id=?",
        (NOW + 500, job_id),
    )
    with pytest.raises(sqlite3.IntegrityError, match="question payload removed"):
        db.execute(delete_job, (job_id,))
    db.execute(
        "UPDATE question_registrations SET question_ciphertext=NULL WHERE id=?",
        (registration_id,),
    )
    assert db.execute(delete_job, (job_id,)).rowcount == 1
    with pytest.raises(sqlite3.IntegrityError, match="active registration"):
        queue_job(db, registration_id)


def test_result_expiry_erases_payload_and_retains_owner_scoped_receipt(db):
    registration_id = register(db)
    job_id = queue_job(db, registration_id)
    claim = claim_job(db)
    db.execute(
        "UPDATE question_registrations SET question_ciphertext=NULL WHERE id=?",
        (registration_id,),
    )
    execution = save_result(db, claim)["execution_id"]

    def lookup(owner):
        return db.execute(
            """SELECT outcome, execution_id, result_ciphertext, result_expires_at, metadata_expires_at
               FROM jobs JOIN job_results ON job_id=id WHERE registration_id=? AND owner_id=?""",
            (registration_id, owner),
        ).fetchone()

    stored = lookup(OWNER)
    expiry = NOW + 2_000 + 600_000
    metadata_expiry = NOW + 2_000 + 86_400_000
    assert tuple(stored) == (
        "b_complete",
        execution,
        RESULT_PAYLOAD,
        expiry,
        metadata_expiry,
    )
    assert expiry > claim["deadline_at"]
    assert lookup("other-owner") is None
    with pytest.raises(sqlite3.IntegrityError, match="immutable"):
        db.execute(
            "UPDATE job_results SET result_ciphertext='replacement' WHERE job_id=?",
            (job_id,),
        )
    with pytest.raises(sqlite3.IntegrityError, match="remove the job"):
        db.execute("DELETE FROM job_results WHERE job_id=?", (job_id,))

    clear = "UPDATE job_results SET result_ciphertext=NULL WHERE result_ciphertext IS NOT NULL AND result_expires_at <= ?"
    assert db.execute(clear, (expiry - 1,)).rowcount == 0
    assert db.execute(clear, (expiry,)).rowcount == 1
    assert tuple(lookup(OWNER)) == (
        "b_complete",
        execution,
        None,
        expiry,
        metadata_expiry,
    )
    with pytest.raises(sqlite3.IntegrityError, match="immutable"):
        db.execute(
            "UPDATE job_results SET result_ciphertext=? WHERE job_id=?",
            (RESULT_PAYLOAD, job_id),
        )
    assert db.execute("SELECT state FROM jobs").fetchone()[0] == "completed"

    with pytest.raises(sqlite3.IntegrityError, match="FOREIGN KEY"):
        db.execute("DELETE FROM question_registrations WHERE id=?", (registration_id,))
    assert (
        db.execute(
            "DELETE FROM jobs WHERE metadata_expires_at <= ?", (metadata_expiry,)
        ).rowcount
        == 1
    )
    assert lookup(OWNER) is None
    assert not db.execute("SELECT * FROM job_results").fetchall()
    with pytest.raises(sqlite3.IntegrityError, match="active registration"):
        queue_job(db, registration_id)


@pytest.mark.asyncio
async def test_day7_queue_client_works_with_wire_fields_backed_by_new_schema(db):
    registration_id = register(db, provider="claude", web_search=1)
    job_id = queue_job(db, registration_id, provider="claude")
    seen_acks = []

    def gateway_fixture(request):
        body = json.loads(request.content)
        if request.url.path == "/worker/claim":
            assert body == {} and request.headers["X-CrossCheck-Claude-Enabled"] == "1"
            claim = claim_job(db, provider="claude")
            if claim is None:
                return httpx.Response(204)
            registration = db.execute(
                "SELECT * FROM question_registrations WHERE id=?",
                (claim["registration_id"],),
            ).fetchone()
            assert registration["question_ciphertext"] == QUESTION_PAYLOAD
            db.execute(
                "UPDATE question_registrations SET question_ciphertext=NULL WHERE id=?",
                (registration_id,),
            )
            return httpx.Response(
                200,
                json={
                    "job_id": claim["id"],
                    "kind": "crosscheck",
                    "seconds_remaining": (claim["deadline_at"] - claim["claimed_at"])
                    / 1000,
                    "input": {
                        "question": QUESTION,
                        "context": "",
                        "provider": registration["provider"],
                        "model": registration["model"],
                        "reasoning_effort": registration["reasoning_effort"],
                        "web_search": bool(registration["web_search"]),
                    },
                },
            )
        assert request.url.path == "/worker/complete" and body["kind"] == "crosscheck"
        claim = db.execute(
            "SELECT * FROM jobs WHERE id=? AND claim_worker_id=?",
            (body["job_id"], CLAIMANT),
        ).fetchone()
        saved = save_result(
            db,
            claim,
            execution_id=body["execution_id"],
            outcome=body["result"]["status"],
            worker_started_at=body["worker_started_at"],
            worker_finished_at=body["worker_finished_at"],
            worker_elapsed_ms=body["worker_elapsed_ms"],
        )
        if saved is not None:
            ack = "completed"
        else:
            existing = db.execute(
                "SELECT execution_id FROM job_results WHERE job_id=?", (claim["id"],)
            ).fetchone()
            assert existing["execution_id"] == body["execution_id"]
            ack = "already_completed"
        seen_acks.append(ack)
        return httpx.Response(200, json={"status": ack})

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(gateway_fixture)
    ) as client:
        host = "gateway-test.chatgpt.site"
        queue = QueueClient(
            client,
            f"https://{host}",
            "synthetic",
            "0" * 64,
            {Provider.CLAUDE},
            trusted_host=host,
        )
        job = await queue.claim()
        assert (
            str(job.job_id) == job_id and job.question == QUESTION and job.context == ""
        )
        assert job.options.web_search
        assert await queue.claim() is None
        receipt = JobCompletion(
            job_id=job.job_id,
            execution_id=uuid4(),
            options=job.options,
            worker_started_at=datetime.fromisoformat(STARTED).astimezone(UTC),
            worker_finished_at=datetime.fromisoformat(FINISHED).astimezone(UTC),
            worker_elapsed_ms=1_111,
            result=ProviderResult(
                outcome="b_complete",
                answer="독립 답변",
                requested_model=job.options.model,
                requested_effort=job.options.reasoning_effort,
                duration_seconds=1.111,
            ),
        )
        await queue.complete(receipt, 1)
        await queue.complete(receipt, 1)
    assert seen_acks == ["completed", "already_completed"]
    assert db.execute("SELECT count(*) FROM job_results").fetchone()[0] == 1


@pytest.mark.parametrize(
    ("state", "claimed", "deadline"),
    [
        ("expired", False, NOW + 12_000),
        ("timed_out", True, NOW + 117_000),
        ("cancelled", False, NOW + 12_000),
        ("cancelled", True, NOW + 117_000),
    ],
)
def test_terminal_transition_cannot_extend_original_deadline(
    db, state, claimed, deadline
):
    job_id = queue_job(db, register(db))
    if claimed:
        assert claim_job(db)["id"] == job_id

    def transition(at):
        db.execute(
            "UPDATE jobs SET state=?, finished_at=? WHERE id=?",
            (state, at, job_id),
        )

    invalid_time = deadline if state == "cancelled" else deadline + 1
    with pytest.raises(sqlite3.IntegrityError, match="violates its deadline"):
        transition(invalid_time)
    transition(deadline - 1 if state == "cancelled" else deadline)
    stored = db.execute(
        "SELECT state, finished_at, metadata_expires_at FROM jobs WHERE id=?", (job_id,)
    ).fetchone()
    assert stored["state"] == state
    assert stored["metadata_expires_at"] == stored["finished_at"] + 86_400_000
