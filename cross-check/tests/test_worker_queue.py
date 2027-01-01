import asyncio
import json
import signal
import sys
from datetime import UTC, datetime
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest
from pydantic import ValidationError

from app.application.orchestrator import Orchestrator
from app.application.ports import QueueError
from app.domain.enums import JobState, Provider, ProviderErrorCode
from app.domain.models import (
    JobCompletion,
    ProviderOptions,
    ProviderResult,
    WebEvidence,
    WebSource,
    WebToolEvent,
)
from app.infrastructure import queue as sites_queue
from app.infrastructure.queue import (
    QueueClient,
    SitesOriginError,
    serialize_sites_result,
)
from app.providers import claude
from app.worker import worker as worker_module
from app.worker.worker import Worker

HOST = "queue-owner.chatgpt.site"
ORIGIN = f"https://{HOST}"
JSON_HEADERS = {"content-type": "application/json"}
QUESTION = "  원문 질문\r\n😀  "


def claim_payload(**changes):
    return {
        "job_id": str(uuid4()),
        "kind": "crosscheck",
        "seconds_remaining": 100.0,
        "input": {
            "question": QUESTION,
            "context": "",
            "provider": "gpt",
            "model": "gpt-6.1-sol",
            "reasoning_effort": "medium",
            "web_search": False,
        },
    } | changes


def make_queue(client, *, site_url=ORIGIN, provider=Provider.GPT):
    return QueueClient(
        client,
        site_url,
        "test-sites-token",
        "0" * 64,
        {provider},
        trusted_host=HOST,
    )


class ProviderStub:
    def __init__(self, error=None):
        self.error = error
        self.jobs = []

    async def execute(self, job):
        self.jobs.append(job)
        return ProviderResult(
            outcome=self.error or "b_complete",
            error_code=self.error,
            answer=None if self.error else "독립 답변 🧪",
            requested_model=job.options.model,
            reported_model=job.options.model,
            requested_effort=job.options.reasoning_effort,
            duration_seconds=0.25,
        )


def status_response(request, state=JobState.CLAIMED):
    assert request.method == "POST"
    assert request.headers["X-CrossCheck-Worker-Token"] == "0" * 64
    payload = json.loads(request.content)
    assert set(payload) == {"job_id"}
    return httpx.Response(200, json={**payload, "state": state})


def make_worker(client, provider):
    return Worker(make_queue(client), Orchestrator({Provider.GPT: provider}))


@pytest.fixture
def clock(monkeypatch):
    state = SimpleNamespace(now=10.0, sleeps=[])

    async def sleep(seconds):
        state.sleeps.append(seconds)
        state.now += seconds

    fake_asyncio = SimpleNamespace(timeout=asyncio.timeout, sleep=sleep)
    monkeypatch.setattr(sites_queue, "perf_counter", lambda: state.now)
    monkeypatch.setattr(worker_module, "perf_counter", lambda: state.now)
    monkeypatch.setattr(sites_queue, "asyncio", fake_asyncio)
    worker_asyncio = SimpleNamespace(
        sleep=sleep,
        wait=asyncio.wait,
        TaskGroup=asyncio.TaskGroup,
        FIRST_COMPLETED=asyncio.FIRST_COMPLETED,
    )
    monkeypatch.setattr(worker_module, "asyncio", worker_asyncio)
    return state


@pytest.fixture
def receipt():
    at = datetime(2026, 12, 30, 1, 2, 3, 456000, tzinfo=UTC)
    options = ProviderOptions(provider="gpt", model="gpt-6.1-sol")
    return JobCompletion(
        job_id=uuid4(),
        execution_id=uuid4(),
        options=options,
        result=ProviderResult(
            outcome="b_complete",
            answer="독립 답변 🧪",
            requested_model=options.model,
            reported_model=options.model,
            requested_effort=options.reasoning_effort,
            duration_seconds=1.0,
        ),
        worker_started_at=at,
        worker_finished_at=at,
        worker_elapsed_ms=25,
    )


@pytest.mark.asyncio
async def test_claim_and_completion_response_loss_keep_at_most_one_inference(clock):
    lost_claim = claim_payload()
    delivered_claim = claim_payload()
    pending = [lost_claim, delivered_claim]
    claimed_ids = set()
    submissions = []
    stored = {}

    def server(request):
        if request.url.path == "/worker/status":
            return status_response(request)
        assert request.url.host == HOST
        assert request.headers["X-CrossCheck-GPT-Enabled"] == "1"
        if request.url.path == "/worker/claim":
            assert request.content == b"{}"
            if not pending:
                return httpx.Response(401)
            job = pending.pop(0)
            assert job["job_id"] not in claimed_ids
            claimed_ids.add(job["job_id"])
            if job is lost_claim:
                raise httpx.ReadError(
                    "claim was committed before the response was lost"
                )
            # Delay the claim response by three seconds.
            clock.now += 3
            return httpx.Response(200, json=job)

        assert request.url.path == "/worker/complete"
        assert request.headers["Content-Type"] == "application/json"
        submissions.append(request.content)
        packet = json.loads(request.content)
        key = (packet["job_id"], packet["execution_id"])
        if len(submissions) == 1:
            return httpx.Response(503)
        if key not in stored:
            stored[key] = request.content
            raise httpx.ReadError("result was committed before the response was lost")
        assert stored[key] == request.content
        return httpx.Response(200, json={"status": "already_completed"})

    provider = ProviderStub()
    async with httpx.AsyncClient(transport=httpx.MockTransport(server)) as client:
        with pytest.raises(QueueError, match="access_rejected"):
            await make_worker(client, provider).run()

    assert len(claimed_ids) == 2
    [job] = provider.jobs
    assert str(job.job_id) == delivered_claim["job_id"]
    assert job.question == QUESTION and job.context == ""
    assert (
        job.timeout_seconds == 81.0
    )  # 100 - 3 s transport - 1 s margin - 15 s receipt
    assert len(submissions) == 3 and len(set(submissions)) == 1
    assert len(stored) == 1
    assert clock.sleeps == [2.0, 0.5, 1.0]


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [400, 409, 503])
async def test_job_receipt_failure_does_not_stop_next_job(clock, status):
    jobs = [claim_payload(), claim_payload()]
    submitted = []

    def server(request):
        if request.url.path == "/worker/status":
            return status_response(request)
        if request.url.path == "/worker/claim":
            return (
                httpx.Response(200, json=jobs.pop(0)) if jobs else httpx.Response(403)
            )
        job_id = json.loads(request.content)["job_id"]
        submitted.append(job_id)
        if job_id == submitted[0]:
            return httpx.Response(status)
        return httpx.Response(200, json={"status": "completed"})

    provider = ProviderStub()
    async with httpx.AsyncClient(transport=httpx.MockTransport(server)) as client:
        with pytest.raises(QueueError, match="access_rejected"):
            await make_worker(client, provider).run()

    first, second = (str(job.job_id) for job in provider.jobs)
    assert submitted == [first] * (3 if status == 503 else 1) + [second]


@pytest.mark.asyncio
@pytest.mark.parametrize("stop", [True, False])
async def test_provider_failure_reports_status_and_auth_failure_stops(clock, stop):
    error = (
        ProviderErrorCode.AUTHENTICATION_FAILED
        if stop
        else ProviderErrorCode.MODEL_CALL_FAILED
    )
    claims = []
    statuses = []

    def server(request):
        if request.url.path == "/worker/status":
            return status_response(request)
        if request.url.path == "/worker/claim":
            claims.append(request.url.path)
            if len(claims) == 1:
                return httpx.Response(200, json=claim_payload())
            return httpx.Response(403)
        statuses.append(json.loads(request.content)["result"])
        return httpx.Response(200, json={"status": "completed"})

    provider = ProviderStub(error)
    async with httpx.AsyncClient(transport=httpx.MockTransport(server)) as client:
        with pytest.raises(
            QueueError, match="provider_access_blocked" if stop else "access_rejected"
        ):
            await make_worker(client, provider).run()

    assert statuses == [{"status": error.value}]
    assert len(claims) == (1 if stop else 2)


@pytest.mark.asyncio
@pytest.mark.parametrize(("remaining", "delivered"), [(1, False), (6, True)])
async def test_short_claim_budget_skips_inference(clock, remaining, delivered):
    submitted = []
    provider = ProviderStub()

    def server(request):
        if request.url.path == "/worker/claim":
            return httpx.Response(200, json=claim_payload(seconds_remaining=remaining))
        submitted.append(json.loads(request.content)["result"])
        return httpx.Response(200, json={"status": "completed"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(server)) as client:
        queue = make_queue(client)
        worker = Worker(queue, Orchestrator({Provider.GPT: provider}))
        job = await queue.claim()
        assert job is not None
        if delivered:
            await worker.process_job(job)
        else:
            with pytest.raises(QueueError, match="job_timeout"):
                await worker.process_job(job)

    assert not provider.jobs
    assert submitted == ([{"status": "timeout"}] if delivered else [])


@pytest.mark.asyncio
async def test_completion_retries_ambiguous_ack_with_exact_body(clock, receipt):
    bodies = []
    ack = iter(
        [
            httpx.Response(
                200,
                headers=JSON_HEADERS,
                content=b'{"status":"completed","status":"other"}',
            ),
            httpx.Response(200, headers=JSON_HEADERS, content=b"{"),
            httpx.Response(200, json={"status": "already_completed"}),
        ]
    )

    def server(request):
        bodies.append(request.content)
        return next(ack)

    async with httpx.AsyncClient(transport=httpx.MockTransport(server)) as client:
        await make_queue(client).complete(receipt, 10.0)

    assert len(bodies) == 3 and len(set(bodies)) == 1
    packet = json.loads(bodies[0])
    assert set(packet) == {
        "job_id",
        "execution_id",
        "kind",
        "result",
        "worker_started_at",
        "worker_finished_at",
        "worker_elapsed_ms",
    }
    assert packet["job_id"] == str(receipt.job_id)
    assert packet["execution_id"] == str(receipt.execution_id)
    assert (
        packet["worker_started_at"]
        == packet["worker_finished_at"]
        == "2026-12-30T01:02:03.456Z"
    )
    assert packet["worker_elapsed_ms"] == 25


@pytest.mark.asyncio
async def test_completion_stops_retry_when_deadline_passes(clock, receipt):
    requests = []

    def server(request):
        requests.append(request)
        clock.now += 0.9
        return httpx.Response(503)

    async with httpx.AsyncClient(transport=httpx.MockTransport(server)) as client:
        with pytest.raises(QueueError, match="job_timeout"):
            await make_queue(client).complete(receipt, 1)
    assert len(requests) == 1
    assert clock.sleeps == [pytest.approx(0.1)]


@pytest.mark.asyncio
async def test_complete_enforces_http_attempt_timeout_and_propagates_cancellation(
    receipt,
):
    entered = asyncio.Event()
    cancelled = asyncio.Event()

    async def stall(request):
        entered.set()
        try:
            await asyncio.Future()
        finally:
            cancelled.set()

    async with httpx.AsyncClient(transport=httpx.MockTransport(stall)) as client:
        queue = make_queue(client)
        with pytest.raises(QueueError, match="job_timeout"):
            await queue.complete(receipt, 0.01)
        assert cancelled.is_set()

        entered.clear()
        cancelled.clear()
        task = asyncio.create_task(queue.complete(receipt, 5))
        await asyncio.wait_for(entered.wait(), timeout=2)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert cancelled.is_set()


@pytest.mark.asyncio
async def test_worker_cancellation_reaps_active_provider_without_result():
    entered = asyncio.Event()
    cleaned = asyncio.Event()
    paths = []

    class ProviderStall:
        async def execute(self, job):
            entered.set()
            try:
                await asyncio.Future()
            finally:
                cleaned.set()

    def server(request):
        paths.append(request.url.path)
        if request.url.path == "/worker/status":
            return status_response(request)
        assert request.url.path == "/worker/claim"
        return httpx.Response(200, json=claim_payload())

    async with httpx.AsyncClient(transport=httpx.MockTransport(server)) as client:
        task = asyncio.create_task(make_worker(client, ProviderStall()).run())
        await asyncio.wait_for(entered.wait(), timeout=2)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    assert cleaned.is_set() and client.is_closed
    assert paths == ["/worker/claim", "/worker/status"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "changes",
    [
        {"initial_answer": "A draft"},
        {"job_id": "12345678123412341234123456789123"},
        {"seconds_remaining": 1227.001},
        {"seconds_remaining": True},
        {"seconds_remaining": "90"},
        {"seconds_remaining": -1},
    ],
)
async def test_claim_rejects_invalid_envelope(changes):
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(
            lambda _: httpx.Response(200, json=claim_payload(**changes))
        )
    ) as client:
        with pytest.raises(QueueError, match="invalid_job") as error:
            await make_queue(client).claim()
    assert error.value.job_scoped


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "changes",
    [
        {"initial_answer": "A draft"},
        {"context": "A draft"},
        {"question": "한" * 2731},
        {"question": "\ufeff"},
        {"web_search": 1},
        {"model": "claude-sonnet-5-5"},
        {"provider": "claude", "model": "claude-sonnet-5-5"},
    ],
)
async def test_claim_rejects_non_independent_or_invalid_input(changes):
    payload = claim_payload()
    payload["input"].update(changes)

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(lambda _: httpx.Response(200, json=payload))
    ) as client:
        with pytest.raises(QueueError, match="invalid_job"):
            await make_queue(client).claim()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "body",
    [
        b"{",
        b"[]",
        b'{"input":"\xff"}',
        "{}".encode("utf-16"),
        b'{"x":NaN}',
        b'{"input":{"question":"independent","question":"draft"}}',
        b"[" * 1100 + b"]" * 1100,
    ],
)
async def test_claim_rejects_malformed_or_ambiguous_json(body):
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(
            lambda _: httpx.Response(200, content=body, headers=JSON_HEADERS)
        )
    ) as client:
        with pytest.raises(QueueError, match="invalid_job"):
            await make_queue(client).claim()


@pytest.mark.asyncio
async def test_queue_closes_oversized_stream_without_reading_the_rest():
    class Oversized(httpx.AsyncByteStream):
        closed = False

        async def __aiter__(self):
            yield b" " * (64 * 1024)
            yield b"1"
            pytest.fail("oversized stream was not stopped")

        async def aclose(self):
            self.closed = True

    stream = Oversized()
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(
            lambda _: httpx.Response(200, stream=stream, headers=JSON_HEADERS)
        )
    ) as client:
        with pytest.raises(QueueError, match="invalid_job"):
            await make_queue(client).claim()
    assert stream.closed


@pytest.mark.asyncio
async def test_claim_rejects_echo_then_polls_other_work(clock):
    responses = iter(
        [
            httpx.Response(200, json={"kind": "echo", "message": "diagnostic"}),
            httpx.Response(200, json=claim_payload()),
            httpx.Response(200, json={"status": "completed"}),
            httpx.Response(403),
        ]
    )
    provider = ProviderStub()

    def server(request):
        if request.url.path == "/worker/status":
            return status_response(request)
        return next(responses)

    async with httpx.AsyncClient(transport=httpx.MockTransport(server)) as client:
        with pytest.raises(QueueError, match="access_rejected"):
            await make_worker(client, provider).run()
    [job] = provider.jobs
    assert job.question == QUESTION
    assert clock.sleeps == [2.0]


@pytest.mark.asyncio
async def test_queue_refuses_unapproved_origin_and_never_follows_redirect():
    requests = []

    def server(request):
        requests.append(request)
        return httpx.Response(
            307, headers={"location": "https://elsewhere.chatgpt.site/"}
        )

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(server),
        follow_redirects=True,
        auth=("default-user", "default-password"),
    ) as client:
        with pytest.raises(SitesOriginError, match="approved HTTPS"):
            make_queue(client, site_url="https://elsewhere.chatgpt.site")
        assert not requests
        with pytest.raises(QueueError, match="access_rejected"):
            await make_queue(client).claim()

    [request] = requests
    assert request.url.host == HOST
    assert "Authorization" not in request.headers


@pytest.mark.parametrize("provider", list(Provider))
def test_web_evidence_matches_poc_shape_and_keeps_evidence_distinct(receipt, provider):
    found = "https://example.org/search"
    visited = "https://example.org/page"
    bad_port = "https://example.org:not-a-port"
    extra = tuple(WebSource(url=f"https://example.org/{i}") for i in range(30))
    receipt = receipt.model_copy(
        update={
            "options": ProviderOptions(
                provider=provider,
                model="gpt-6.1-sol"
                if provider == Provider.GPT
                else "claude-sonnet-5-5",
                web_search=True,
            ),
            "result": receipt.result.model_copy(
                update={
                    "evidence": WebEvidence(
                        tool_events=(
                            WebToolEvent(tool_name="web_search", status="completed"),
                            WebToolEvent(
                                tool_name="web_fetch",
                                status="completed",
                                target_url=visited,
                            ),
                            WebToolEvent(
                                tool_name="find_in_page",
                                status="completed",
                                target_url=visited,
                            ),
                        )
                        + (WebToolEvent(tool_name="web_search", status="completed"),)
                        * 15,
                        sources=(
                            WebSource(url=found, source_type="search_result"),
                            WebSource(
                                url=found, title="검색 출처", source_type="citation"
                            ),
                            WebSource(url=visited, source_type="page_target"),
                            WebSource(url=bad_port),
                            WebSource(url="https://[::1]invalid/"),
                            WebSource(url="javascript:discarded"),
                        )
                        + extra,
                    )
                }
            ),
        }
    )

    result = serialize_sites_result(receipt)
    assert set(result) == {"status", "answer", "sources", "metadata"}
    assert len(result["sources"]) == 24
    assert result["sources"][:2] == [
        {
            "url": found,
            "title": "검색 출처",
            "evidence": ["search_result", "answer_citation"],
        },
        {"url": visited, "title": visited, "evidence": ["page_fetch", "find_in_page"]},
    ]
    metadata = result["metadata"]
    assert metadata["web_calls"] == 18
    assert metadata["input_fields"] == ["question", "context"]
    evidence = metadata["web_evidence"]
    assert evidence["search_performed"] and evidence["page_fetch_performed"]
    assert evidence["claim_status"] == "not_verified_by_worker"
    assert len(evidence["calls"]) == 16 and evidence["calls_truncated"]
    assert evidence["calls"][0]["action"] == (
        "search" if provider == Provider.GPT else "WebSearch"
    )
    assert evidence["calls"][1]["action"] == (
        "open_page" if provider == Provider.GPT else "WebFetch"
    )


def test_result_size_matches_compact_utf8_and_escapes(receipt):
    prefix = '한😀"\n'
    template = receipt.model_copy(
        update={"result": receipt.result.model_copy(update={"answer": prefix})}
    )
    encoded = json.dumps(
        serialize_sites_result(template), ensure_ascii=False, separators=(",", ":")
    ).encode("utf-8")
    answer = prefix + "x" * (120 * 1024 - len(encoded))
    just_fits = receipt.model_copy(
        update={"result": receipt.result.model_copy(update={"answer": answer})}
    )
    too_large = receipt.model_copy(
        update={"result": receipt.result.model_copy(update={"answer": answer + "y"})}
    )
    blank_to_poc = receipt.model_copy(
        update={"result": receipt.result.model_copy(update={"answer": "\ufeff"})}
    )

    assert serialize_sites_result(just_fits)["answer"] == answer
    assert serialize_sites_result(too_large) == {"status": "response_too_large"}
    assert serialize_sites_result(blank_to_poc) == {"status": "incomplete_response"}


def test_completion_model_enforces_the_new_job_window(receipt):
    assert JobCompletion.model_validate(
        {**dict(receipt), "worker_elapsed_ms": 1_227_000}
    )
    with pytest.raises(ValidationError, match="worker_elapsed_ms"):
        JobCompletion.model_validate({**dict(receipt), "worker_elapsed_ms": 1_227_001})


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("state", "error"),
    [
        (JobState.CANCELLED, "job_cancelled"),
        (JobState.TIMED_OUT, "job_timed_out"),
        (JobState.COMPLETED, "job_completed"),
    ],
)
async def test_worker_does_not_start_inference_for_a_terminal_claim(state, error):
    provider = ProviderStub()

    def server(request):
        if request.url.path == "/worker/claim":
            return httpx.Response(200, json=claim_payload())
        assert request.url.path == "/worker/status"
        return status_response(request, state)

    async with httpx.AsyncClient(transport=httpx.MockTransport(server)) as client:
        queue = make_queue(client)
        job = await queue.claim()
        with pytest.raises(QueueError, match=error) as failure:
            await make_worker(client, provider).process_job(job)
    assert failure.value.job_scoped
    assert provider.jobs == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("code", "changes", "error", "job_scoped"),
    [
        (200, {"state": "queued"}, "invalid_job_status", True),
        (200, {"job_id": "incorrect"}, "invalid_job_status", True),
        (200, {"owner_id": "unexpected"}, "invalid_job_status", True),
        (404, {}, "job_not_found", True),
        (403, {}, "access_rejected", False),
        (302, {}, "access_rejected", False),
        (503, {}, "http_503", False),
    ],
)
async def test_job_status_response_is_strict(code, changes, error, job_scoped):
    def server(request):
        assert request.url.path == "/worker/status"
        response = status_response(request)
        return httpx.Response(code, json=json.loads(response.content) | changes)

    async with httpx.AsyncClient(transport=httpx.MockTransport(server)) as client:
        with pytest.raises(QueueError, match=error) as failure:
            await make_queue(client).get_status(uuid4(), 1)
    assert failure.value.job_scoped is job_scoped
    assert failure.value.retryable is (code == 503)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("response_code", "state", "error", "cancel_worker"),
    [
        (200, JobState.CANCELLED, "job_cancelled", False),
        (403, None, "access_rejected", False),
        (200, JobState.CANCELLED, "job_cancelled", True),
    ],
)
async def test_worker_cancels_provider_after_status_change(
    monkeypatch, response_code, state, error, cancel_worker
):
    monkeypatch.setattr(worker_module, "_STATUS_POLL_SECONDS", 0.01)
    entered = asyncio.Event()
    cleaning = asyncio.Event()
    can_exit = asyncio.Event()
    checks = 0

    class ProviderStall:
        async def execute(self, job):
            entered.set()
            try:
                await asyncio.Future()
            finally:
                cleaning.set()
                await can_exit.wait()

    async def server(request):
        nonlocal checks
        if request.url.path == "/worker/claim":
            return httpx.Response(200, json=claim_payload())
        assert request.url.path == "/worker/status"
        checks += 1
        if checks == 1:
            return status_response(request)
        await entered.wait()
        if checks == 2:
            return httpx.Response(503)
        if response_code == 403:
            return httpx.Response(403)
        return status_response(request, state)

    async with httpx.AsyncClient(transport=httpx.MockTransport(server)) as client:
        queue = make_queue(client)
        job = await queue.claim()
        task = asyncio.create_task(
            make_worker(client, ProviderStall()).process_job(job)
        )
        try:
            await asyncio.wait_for(cleaning.wait(), 2)
            if cancel_worker:
                task.cancel()
                await asyncio.sleep(0)
                task.cancel()
                await asyncio.sleep(0)
            assert not task.done()
        finally:
            can_exit.set()
        failure = (
            pytest.raises(asyncio.CancelledError)
            if cancel_worker
            else pytest.raises(QueueError, match=error)
        )
        with failure:
            await asyncio.wait_for(task, 2)
    assert checks == 3


@pytest.mark.asyncio
async def test_finishing_execution_cancels_pending_status_io(monkeypatch):
    monkeypatch.setattr(worker_module, "_STATUS_POLL_SECONDS", 0.01)
    polling = asyncio.Event()
    closed = asyncio.Event()
    submitted = []
    checks = 0

    class ProviderWait(ProviderStub):
        async def execute(self, job):
            await polling.wait()
            return await super().execute(job)

    class PendingBody(httpx.AsyncByteStream):
        async def __aiter__(self):
            polling.set()
            await asyncio.Future()
            yield b""

        async def aclose(self):
            closed.set()

    def server(request):
        nonlocal checks
        if request.url.path == "/worker/claim":
            return httpx.Response(200, json=claim_payload())
        if request.url.path == "/worker/status":
            checks += 1
            if checks == 1:
                return status_response(request)
            return httpx.Response(200, stream=PendingBody(), headers=JSON_HEADERS)
        assert request.url.path == "/worker/complete"
        assert closed.is_set()
        submitted.append(request.content)
        return httpx.Response(200, json={"status": "completed"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(server)) as client:
        job = await make_queue(client).claim()
        await asyncio.wait_for(make_worker(client, ProviderWait()).process_job(job), 2)
    assert len(submitted) == 1


@pytest.mark.asyncio
async def test_remote_cancellation_reaps_a_real_local_claude_subprocess(
    monkeypatch, tmp_path
):
    monkeypatch.setattr(worker_module, "_STATUS_POLL_SECONDS", 0.01)
    monkeypatch.setattr(
        claude,
        "_RUNTIME_COMMAND",
        (sys.executable, "-I", "-c", "import time; time.sleep(10)"),
    )
    real_spawn = asyncio.create_subprocess_exec
    spawned = asyncio.Event()
    processes = []
    checks = 0

    async def capture_spawn(*args, **kwargs):
        process = await real_spawn(*args, **kwargs)
        processes.append(process)
        spawned.set()
        return process

    monkeypatch.setattr(asyncio, "create_subprocess_exec", capture_spawn)
    claim = claim_payload()
    claim["input"].update(provider="claude", model="claude-sonnet-5-5")

    async def server(request):
        nonlocal checks
        if request.url.path == "/worker/claim":
            return httpx.Response(200, json=claim)
        assert request.url.path == "/worker/status"
        checks += 1
        if checks == 1:
            return status_response(request)
        await spawned.wait()
        return status_response(request, JobState.CANCELLED)

    provider = claude.ClaudeProvider(tmp_path, usage_credits_disabled=True)
    async with httpx.AsyncClient(transport=httpx.MockTransport(server)) as client:
        queue = make_queue(client, provider=Provider.CLAUDE)
        worker = Worker(queue, Orchestrator({Provider.CLAUDE: provider}))
        job = await queue.claim()
        with pytest.raises(QueueError, match="job_cancelled"):
            await asyncio.wait_for(worker.process_job(job), 2)

    [process] = processes
    assert process.returncode == -signal.SIGKILL
    assert process.stdout.at_eof()


@pytest.mark.asyncio
async def test_status_preflight_retries_a_temporary_error_within_original_budget(clock):
    checks = 0
    provider = ProviderStub()

    def server(request):
        nonlocal checks
        if request.url.path == "/worker/claim":
            return httpx.Response(200, json=claim_payload())
        if request.url.path == "/worker/status":
            checks += 1
            clock.now += 1
            if checks == 1:
                return httpx.Response(503)
            return status_response(request)
        assert request.url.path == "/worker/complete"
        return httpx.Response(200, json={"status": "completed"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(server)) as client:
        job = await make_queue(client).claim()
        await make_worker(client, provider).process_job(job)

    [executed] = provider.jobs
    assert checks == 2
    assert clock.sleeps == [0.5]
    assert executed.timeout_seconds == 81.5


@pytest.mark.asyncio
async def test_unexpected_provider_task_cancellation_is_a_job_failure():
    class SelfCancellingProvider:
        async def execute(self, _job):
            raise asyncio.CancelledError

    submitted = []

    def server(request):
        if request.url.path == "/worker/status":
            return status_response(request)
        if request.url.path == "/worker/claim":
            return httpx.Response(200, json=claim_payload())
        assert request.url.path == "/worker/complete"
        submitted.append(json.loads(request.content)["result"])
        return httpx.Response(200, json={"status": "completed"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(server)) as client:
        job = await make_queue(client).claim()
        await make_worker(client, SelfCancellingProvider()).process_job(job)
    assert submitted == [{"status": "model_call_failed"}]


def test_worker_omits_web_evidence_when_search_is_disabled(receipt):
    receipt = receipt.model_copy(
        update={
            "result": receipt.result.model_copy(
                update={
                    "evidence": WebEvidence(
                        sources=(WebSource(url="https://example.org/old"),),
                        tool_events=(
                            WebToolEvent(tool_name="web_search", status="completed"),
                        ),
                    )
                }
            )
        }
    )
    result = serialize_sites_result(receipt)
    assert result["sources"] == []
    assert result["metadata"]["web_calls"] == 0
    assert result["metadata"]["web_evidence"]["calls"] == []
    assert result["metadata"]["web_evidence"]["search_performed"] is False
