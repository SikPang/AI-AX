import asyncio
import json
import shutil
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
import pytest

from app.application.orchestrator import Orchestrator
from app.domain.enums import Provider
from app.domain.models import ProviderOptions
from app.infrastructure.queue import QueueClient
from app.providers.mock import MockProvider
from app.register_question import register_question
from app.worker.worker import Worker

BRIDGE = Path(__file__).resolve().parents[1] / "gateway/tests/worker-e2e.mjs"
QUESTION = " 원문 질문\r\n😀 "
DRAFT = "합성 A 최초 답변"
OPTIONS = {
    "provider": "gpt",
    "model": "gpt-6.1-sol",
    "reasoning_effort": "medium",
    "web_search": False,
}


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

    async def receive():
        raw = await asyncio.wait_for(process.stdout.readline(), 6)
        assert raw, "Gateway test process closed its output"
        return json.loads(raw)

    async def exchange(message):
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
async def test_registration_through_worker_and_recovery_with_lost_responses():
    jobs = []
    completions = []
    acknowledgements = []

    class CountingMockProvider(MockProvider):
        async def execute(self, job):
            jobs.append(job)
            return await super().execute(job)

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
            test_id, _ = await register_question(
                client,
                site_url="https://local-test.chatgpt.site",
                trusted_host="local-test.chatgpt.site",
                sites_token="mocked-sites-gate",
                registration_token=secrets["registrationToken"],
                question=QUESTION,
                options=ProviderOptions.model_validate(OPTIONS),
            )
            lookup = {"test_question_id": test_id}
            input_args = (
                lookup
                | {"context": "", "question": QUESTION, "initial_answer": DRAFT}
                | OPTIONS
            )
            queued = await exchange(
                tool_message("crosscheck", input_args, owner, action="start_crosscheck")
            )
            queue = QueueClient(
                client,
                "https://local-test.chatgpt.site",
                "mocked-sites-gate",
                secrets["workerToken"],
                {Provider.GPT},
                trusted_host="local-test.chatgpt.site",
            )
            worker = Worker(queue, Orchestrator({Provider.GPT: CountingMockProvider()}))
            job = await queue.claim()
            assert str(job.job_id) == queued["job_id"]
            await worker.process_job(job)
            assert await queue.claim() is None

        # Inspect the prepared response on the server side. A fresh MCP request
        # represents the caller after that response is lost in transit.
        discarded = result_payload(await exchange({"action": "finish_crosscheck"}))
        recovered = result_payload(
            await exchange(tool_message("get_crosscheck_result", lookup, owner))
        )
        assert recovered == discarded
        assert recovered["status"] == "b_complete"
        assert recovered["answer"] == "Mock response"
        assert recovered["job_id"] == queued["job_id"]
        assert recovered["execution_id"] == json.loads(completions[0])["execution_id"]
        assert result_payload(
            await exchange(tool_message("get_crosscheck_result", lookup, "other-user"))
        ) == {"status": "job_not_found"}
        assert result_payload(
            await exchange(tool_message("crosscheck", input_args, owner))
        ) == {"status": "test_question_already_used", "job_id": queued["job_id"]}
        stored = await exchange({"action": "inspect"})

    [executed] = jobs
    assert executed.question == QUESTION
    assert executed.context == ""
    assert DRAFT not in repr(executed)
    assert acknowledgements == ["completed", "already_completed"]
    assert completions[0] == completions[1]
    assert stored["jobs"] == stored["receipts"] == stored["questionCleared"] == 1
    assert recovered["answer"] not in stored["resultEnvelope"]
