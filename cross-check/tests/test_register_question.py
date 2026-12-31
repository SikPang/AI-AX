import json
from uuid import uuid4

import httpx
import pytest

from app import register_question as cli
from app.domain.models import ProviderOptions

HOST = "registration-test.chatgpt.site"
URL = "https://" + HOST
SITES_TOKEN = "fixture-sites-access"
REGISTRATION_TOKEN = "a" * 64
QUESTION = "  한글 😀\r\n````\r\n "
JOB_ID = str(uuid4())
REGISTRATION_RECEIPT = '["v1","mock-iv","mock-authentication-tag"]'
OPTIONS = ProviderOptions(
    provider="claude",
    model="claude-sonnet-5-5",
    reasoning_effort="high",
    web_search=True,
)


def receipt(registration_id):
    return {
        "status": "registered",
        "test_question_id": registration_id,
        "job_id": JOB_ID,
        "registration_receipt": REGISTRATION_RECEIPT,
        "expires_at": "2026-12-31T00:30:00.000Z",
    }


async def register(client, **overrides):
    return await cli.register_question(
        client,
        **(
            {
                "site_url": URL,
                "trusted_host": HOST,
                "sites_token": SITES_TOKEN,
                "registration_token": REGISTRATION_TOKEN,
                "question": QUESTION,
                "options": OPTIONS,
            }
            | overrides
        ),
    )


@pytest.mark.parametrize(
    ("arguments", "options"),
    [
        (
            ["--provider", "gpt"],
            {
                "provider": "gpt",
                "model": "gpt-6.2-sol",
                "reasoning_effort": "high",
                "web_search": False,
            },
        ),
        (
            [],
            {
                "provider": "claude",
                "model": "claude-sonnet-5-6",
                "reasoning_effort": "high",
                "web_search": False,
            },
        ),
        (
            ["--provider", "claude", "--reasoning-effort", "medium", "--web-search"],
            {
                "provider": "claude",
                "model": "claude-sonnet-5-6",
                "reasoning_effort": "medium",
                "web_search": True,
            },
        ),
    ],
)
def test_cli_preserves_file_bytes_and_emits_the_chat_message(
    tmp_path, monkeypatch, capsys, arguments, options
):
    path = tmp_path / "question.txt"
    path.write_bytes(QUESTION.encode("utf-8"))
    registration_id = str(uuid4())
    for name, value in {
        "CROSSCHECK_SITES_URL": URL,
        "CROSSCHECK_TRUSTED_SITES_HOST": HOST,
        "CROSSCHECK_SITES_TOKEN": SITES_TOKEN,
        "CROSSCHECK_REGISTRATION_TOKEN": REGISTRATION_TOKEN,
    }.items():
        monkeypatch.setenv(name, value)

    def send(request):
        assert request.method == "POST"
        assert str(request.url) == URL + "/owner/test-questions"
        assert request.headers["OAI-Sites-Authorization"] == f"Bearer {SITES_TOKEN}"
        assert request.headers["X-CrossCheck-Registration-Token"] == REGISTRATION_TOKEN
        assert request.headers["X-CrossCheck-Registration-Version"] == "2"
        assert "X-CrossCheck-Worker-Token" not in request.headers
        assert json.loads(request.content) == {
            "question": QUESTION,
            **options,
        }
        return httpx.Response(201, json=receipt(registration_id))

    client = httpx.AsyncClient

    def make_client(**kwargs):
        assert kwargs == {"trust_env": False, "follow_redirects": False}
        return client(**kwargs, transport=httpx.MockTransport(send))

    monkeypatch.setattr(httpx, "AsyncClient", make_client)
    assert cli.main(["--question-file", str(path), *arguments]) == 0
    captured = capsys.readouterr()
    _, block = captured.out.split("`````json\n")
    payload = json.loads(block.removesuffix("`````\n"))
    assert payload == {
        "test_question_id": registration_id,
        "registration_receipt": REGISTRATION_RECEIPT,
        "question": QUESTION,
        "context": "",
        **options,
    }
    assert "도구를 호출하거나 B의 결과를 보기 전에" in captured.out
    assert "test_question_id와 registration_receipt를 포함해" in captured.out
    assert f"접수된 B Job {JOB_ID}" in captured.err
    assert "initial_answer" in captured.out
    assert all(
        token not in captured.out + captured.err
        for token in (SITES_TOKEN, REGISTRATION_TOKEN)
    )


@pytest.mark.parametrize("data", [b"\xff", b"x" * 8193, "\ufeff".encode(), b"  \r\n"])
def test_invalid_questions_are_rejected_before_transport(tmp_path, data):
    path = tmp_path / "question.txt"
    path.write_bytes(data)
    with pytest.raises(cli.RegistrationError):
        cli.read_question(path)


@pytest.mark.asyncio
async def test_registration_rejects_other_origins_invalid_tokens_and_redirects():
    received = []

    def redirect(request):
        received.append(request)
        return httpx.Response(307, headers={"Location": "https://other.chatgpt.site/"})

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(redirect),
        follow_redirects=True,
        auth=("default", "password"),
    ) as client:
        with pytest.raises(cli.SitesOriginError):
            await register(client, site_url="https://other.chatgpt.site")
        with pytest.raises(cli.RegistrationError):
            await register(client, registration_token="not-valid")
        assert not received
        with pytest.raises(cli.RegistrationError, match="307"):
            await register(client)
    [request] = received
    assert request.url.host == HOST
    assert "Authorization" not in request.headers


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "body",
    [
        b"\xff",
        b"x" * 4097,
        b'{"status":"registered","status":"registered"}',
        json.dumps(
            receipt(str(uuid4())) | {"expires_at": "2026-02-30T00:30:00.000Z"}
        ).encode(),
        json.dumps(receipt("arbitrary-id")).encode(),
        json.dumps(receipt(str(uuid4())) | {"job_id": "invalid"}).encode(),
        json.dumps(receipt(str(uuid4())) | {"registration_receipt": "x" * 65}).encode(),
        json.dumps(
            {
                "status": "registered",
                "test_question_id": str(uuid4()),
                "expires_at": "2026-12-31T00:30:00.000Z",
            }
        ).encode(),
    ],
)
async def test_registration_rejects_untrusted_success_receipts(body):
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(
            lambda _: httpx.Response(
                201, content=body, headers={"content-type": "application/json"}
            )
        )
    ) as client:
        with pytest.raises(cli.RegistrationError, match="올바른 응답"):
            await register(client)


@pytest.mark.asyncio
async def test_uncertain_registration_response_is_not_automatically_retried():
    attempts = 0

    def lost(request):
        nonlocal attempts
        attempts += 1
        raise httpx.ReadError(
            "test-only value that must not reach the CLI", request=request
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(lost)) as client:
        with pytest.raises(
            cli.RegistrationError, match="등록 응답을 확인하지 못했어요"
        ):
            await register(client)
    assert attempts == 1
