import asyncio
import json
import shutil
from contextlib import asynccontextmanager
from pathlib import Path
from time import perf_counter
from uuid import uuid4

import httpx
import pytest

from app.application.orchestrator import Orchestrator
from app.domain.enums import Provider, ProviderErrorCode
from app.domain.models import (
    PROVIDER_MODELS,
    ProviderOptions,
    WebEvidence,
    WebSource,
    WebToolEvent,
)
from app.infrastructure.queue import QueueClient
from app.providers.mock import MockProvider
from app.register_question import register_question
from app.worker import worker as worker_module
from app.worker.worker import Worker

BRIDGE = Path(__file__).resolve().parents[1] / "gateway/tests/worker-e2e.mjs"
QUESTION = " 원문 질문\r\n😀 "
DRAFT = "합성 A 최초 답변"


@asynccontextmanager
async def gateway_process():
    node = shutil.which("node")
    if node is None:
        pytest.skip("The local Gateway E2E requires Node with node:sqlite.")
    process = await asyncio.create_subprocess_exec(
        node,
        str(BRIDGE),
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
    )
    lock = asyncio.Lock()

    async def receive():
        raw = await asyncio.wait_for(process.stdout.readline(), 6)
        assert raw, "Gateway test process closed its output"
        return json.loads(raw)

    async def exchange(message):
        async with lock:
            process.stdin.write(json.dumps(message).encode() + b"\n")
            await process.stdin.drain()
            return await receive()

    try:
        yield await receive(), exchange
    finally:
        process.stdin.close()
        try:
            await asyncio.wait_for(process.wait(), 6)
        except TimeoutError:
            process.kill()
            await process.wait()


def fetch_message(path, body, *, headers=None, **options):
    return {
        "path": path,
        "body": json.dumps(body, ensure_ascii=False),
        "headers": {"content-type": "application/json"} | (headers or {}),
        **options,
    }


def tool_message(name, args, owner, **options):
    return fetch_message(
        "/mcp",
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": name, "arguments": args},
        },
        identity=owner,
        **options,
    )


def result_payload(response):
    assert response["status"] == 200
    result = json.loads(response["body"])["result"]
    assert json.loads(result["content"][0]["text"]) == result["structuredContent"]
    return result["structuredContent"]


@pytest.mark.asyncio
@pytest.mark.parametrize("entry", ["chat", "cli"])
@pytest.mark.parametrize(
    ("provider", "model", "effort", "first_failure"),
    [
        (Provider.GPT, "gpt-6.2-sol", "high", None),
        (Provider.CLAUDE, "claude-sonnet-5-6", "high", None),
        (Provider.GPT, "gpt-6.1-sol", "medium", None),
        (Provider.CLAUDE, "claude-sonnet-5-5", "high", ProviderErrorCode.TIMEOUT),
        (Provider.GPT, "gpt-6.1-sol", "medium", ProviderErrorCode.MODEL_CALL_FAILED),
    ],
)
async def test_parallel_registration_through_worker_and_recovery_with_lost_responses(
    provider, model, effort, first_failure, entry, monkeypatch
):
    options = ProviderOptions(
        provider=provider,
        model=model,
        reasoning_effort=effort,
        web_search=first_failure is not None,
    )
    jobs = []
    first_attempts = []
    completions = []
    acknowledgements = []
    provider_started = asyncio.Event()
    allow_completion = asyncio.Event()
    provider_start = None
    provider_end = None

    class CountingMockProvider(MockProvider):
        async def execute(self, job):
            nonlocal provider_start, provider_end
            jobs.append(job)
            provider_start = perf_counter()
            provider_started.set()
            result = await super().execute(job)
            if job.options.web_search:
                result = result.model_copy(
                    update={
                        "evidence": WebEvidence(
                            search_performed=True,
                            tool_events=(
                                WebToolEvent(
                                    tool_name="web_search", status="completed"
                                ),
                            ),
                            sources=(WebSource(url="https://example.org/source"),),
                        )
                    }
                )
            provider_end = perf_counter()
            await allow_completion.wait()
            return result

    class FailingProvider:
        async def execute(self, job):
            first_attempts.append(job)
            if first_failure == ProviderErrorCode.TIMEOUT:
                await asyncio.Future()
            raise RuntimeError("synthetic provider failure")

    actual_provider = provider
    providers = {provider: CountingMockProvider(0.18)}
    if first_failure:
        actual_provider = (
            Provider.GPT if provider == Provider.CLAUDE else Provider.CLAUDE
        )
        providers = {
            provider: FailingProvider(),
            actual_provider: CountingMockProvider(0.18),
        }
        if first_failure == ProviderErrorCode.TIMEOUT:
            monkeypatch.setattr(worker_module, "_PROVIDER_BUDGET", 1.5)

    async with gateway_process() as (secrets, exchange):
        owner = secrets["owner"]

        async def sites(request):
            response = await exchange(
                {
                    "path": request.url.path,
                    "headers": dict(request.headers),
                    "body": request.content.decode("utf-8"),
                }
            )
            if request.url.path == "/worker/complete":
                completions.append(request.content)
                acknowledgements.append(json.loads(response["body"])["status"])
                if len(completions) == 1:
                    # The first completion committed before the transport lost its ACK.
                    raise httpx.ReadError("synthetic completion ACK loss")
            return httpx.Response(
                response["status"],
                headers=response["headers"],
                content=response["body"],
            )

        async with httpx.AsyncClient(transport=httpx.MockTransport(sites)) as client:
            if entry == "chat":
                started = result_payload(
                    await exchange(
                        tool_message(
                            "start_crosscheck",
                            {"request_id": str(uuid4()), "question": QUESTION}
                            | options.model_dump(mode="json"),
                            owner,
                        )
                    )
                )
                assert started["status"] == "registered"
                assert "answer" not in started
                registration_id = started["test_question_id"]
                job_id = started["job_id"]
                receipt = started["registration_receipt"]
            else:
                registered = await register_question(
                    client,
                    site_url="https://local-test.chatgpt.site",
                    trusted_host="local-test.chatgpt.site",
                    sites_token="mocked-sites-gate",
                    registration_token=secrets["registrationToken"],
                    question=QUESTION,
                    options=options,
                )
                registration_id = registered.registration_id
                job_id = registered.job_id
                receipt = registered.verification_receipt
            lookup = {"test_question_id": registration_id}
            recovery = lookup | {"initial_answer": DRAFT}
            queue = QueueClient(
                client,
                "https://local-test.chatgpt.site",
                "mocked-sites-gate",
                secrets["workerToken"],
                set(providers),
                trusted_host="local-test.chatgpt.site",
            )
            worker = Worker(queue, Orchestrator(providers))
            job = await queue.claim()
            assert str(job.job_id) == job_id
            async with asyncio.TaskGroup() as tasks:
                tasks.create_task(worker.process_job(job))
                try:
                    await asyncio.wait_for(provider_started.wait(), 2)
                    a_start = perf_counter()
                    await asyncio.sleep(0.12)
                    a_end = perf_counter()
                    input_args = (
                        lookup
                        | {
                            "context": "",
                            "question": QUESTION,
                            "initial_answer": DRAFT,
                            "registration_receipt": receipt,
                        }
                        | options.model_dump(mode="json")
                    )
                    waiting = await exchange(
                        tool_message(
                            "crosscheck", input_args, owner, action="start_result_wait"
                        )
                    )
                    assert waiting == {"waiting": True}
                finally:
                    allow_completion.set()
            assert await queue.claim() is None

        # Inspect the prepared response on the server side. A fresh MCP request
        # represents the caller after that response is lost in transit.
        discarded = result_payload(await exchange({"action": "finish_result_wait"}))
        recovered = result_payload(
            await exchange(tool_message("get_crosscheck_result", recovery, owner))
        )
        assert recovered == discarded
        assert recovered["status"] == "b_complete"
        assert recovered["answer"] == "Mock response"
        assert recovered["job_id"] == job_id
        assert recovered["execution_id"] == json.loads(completions[0])["execution_id"]
        assert result_payload(
            await exchange(
                tool_message("get_crosscheck_result", recovery, "other-user")
            )
        ) == {"status": "job_not_found"}
        assert (
            result_payload(
                await exchange(tool_message("crosscheck", input_args, owner))
            )
            == recovered
        )
        stored = await exchange({"action": "inspect"})

    [executed] = jobs
    if first_failure:
        [first] = first_attempts
        assert first.options == options
        assert first.job_id == executed.job_id and first.question == executed.question
        assert recovered["fallback"] == {
            "from_provider": provider,
            "reason": first_failure,
        }
        assert recovered["metadata"]["provider"] == actual_provider
        assert recovered["metadata"]["web_search"] is True
        assert executed.options == ProviderOptions(
            provider=actual_provider,
            model=PROVIDER_MODELS[actual_provider],
            reasoning_effort=effort,
            web_search=True,
        )
    else:
        assert "fallback" not in recovered
        assert executed.options == options
    assert executed.question == QUESTION
    assert executed.context == ""
    assert DRAFT not in repr(executed)
    assert receipt not in repr(executed)
    assert provider_start < a_end and a_start < provider_end
    serial_reference = (a_end - a_start) + (provider_end - provider_start)
    parallel_elapsed = max(a_end, provider_end) - min(a_start, provider_start)
    assert parallel_elapsed < serial_reference
    print(
        f"Mock A+B critical path {parallel_elapsed:.3f}s vs {serial_reference:.3f}s sequential"
    )
    assert acknowledgements == ["completed", "already_completed"]
    assert completions[0] == completions[1]
    assert stored["jobs"] == stored["receipts"] == stored["questionCleared"] == 1
    assert recovered["answer"] not in stored["resultEnvelope"]
