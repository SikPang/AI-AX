import asyncio
import secrets
import sys
from unittest.mock import AsyncMock

import httpx
import pytest

from app.auth.errors import AuthError, AuthErrorCode
from app.auth.siwc import ChatGPTAuth
from app.domain.enums import Provider
from app.providers.claude import ClaudeProvider
from app.worker import __main__ as entrypoint
from app.worker.config import WorkerConfigError, load_config


@pytest.fixture
def worker_env():
    return {
        "CROSSCHECK_TRUSTED_SITES_HOST": "example-owner.chatgpt.site",
        "CROSSCHECK_SITES_URL": "https://example-owner.chatgpt.site",
        "CROSSCHECK_SITES_TOKEN": secrets.token_urlsafe(32),
        "CROSSCHECK_WORKER_TOKEN": secrets.token_hex(32),
        "CROSSCHECK_PROVIDERS": "gpt,claude",
        "CROSSCHECK_GPT_PLAN_CREDITS_DISABLED": "1",
        "CROSSCHECK_CLAUDE_USAGE_CREDITS_DISABLED": "1",
    }


@pytest.mark.parametrize(
    "url",
    [
        "http://example-owner.chatgpt.site",
        "https://other-owner.chatgpt.site",
        "https://example-owner.chatgpt.site.invalid",
        "https://example-owner.chatgpt.site@other-owner.chatgpt.site",
        "https://@example-owner.chatgpt.site",
        "https://example-owner.chatgpt.site:444",
        "https://example-owner.chatgpt.site/worker",
        "https://example-owner.chatgpt.site?",
        "https://example-owner.chatgpt.site#",
        "https://example-owner.chatgpt.site\n",
    ],
)
def test_rejects_untrusted_or_ambiguous_url(worker_env, url):
    worker_env["CROSSCHECK_SITES_URL"] = url
    with pytest.raises(WorkerConfigError, match="CROSSCHECK_SITES_URL"):
        load_config(worker_env)


@pytest.mark.parametrize(
    ("name", "value"),
    [
        ("CROSSCHECK_TRUSTED_SITES_HOST", "example.invalid"),
        ("CROSSCHECK_SITES_TOKEN", "invalid header\r\n"),
        ("CROSSCHECK_WORKER_TOKEN", "too-short"),
        ("CROSSCHECK_PROVIDERS", ""),
        ("CROSSCHECK_PROVIDERS", "gpt,unknown"),
        ("CROSSCHECK_PROVIDERS", "gpt,gpt"),
        ("CROSSCHECK_GPT_PLAN_CREDITS_DISABLED", "0"),
        ("CROSSCHECK_CLAUDE_USAGE_CREDITS_DISABLED", ""),
    ],
)
def test_rejects_invalid_settings(worker_env, name, value):
    worker_env[name] = value
    with pytest.raises(WorkerConfigError, match=name):
        load_config(worker_env)


def test_normalizes_origin_and_masks_tokens(worker_env):
    worker_env["CROSSCHECK_SITES_URL"] += ":443/"
    config = load_config(worker_env)

    assert config.site_url == "https://example-owner.chatgpt.site"
    assert worker_env["CROSSCHECK_SITES_TOKEN"] not in repr(config)
    assert worker_env["CROSSCHECK_WORKER_TOKEN"] not in repr(config)


@pytest.mark.asyncio
@pytest.mark.parametrize("selection", ["gpt", "claude", "gpt,claude"])
async def test_checks_selected_auth_before_claim_and_closes_on_cancel(
    monkeypatch, worker_env, selection
):
    worker_env["CROSSCHECK_PROVIDERS"] = selection
    enabled = selection.split(",")
    for provider, confirmation in (
        ("gpt", "CROSSCHECK_GPT_PLAN_CREDITS_DISABLED"),
        ("claude", "CROSSCHECK_CLAUDE_USAGE_CREDITS_DISABLED"),
    ):
        if provider not in enabled:
            worker_env.pop(confirmation)
    claim_started = asyncio.Event()
    clients = []
    checks = []

    async def gpt_auth(self):
        checks.append("gpt")
        return secrets.token_urlsafe(32)

    async def claude_auth(self):
        checks.append("claude")
        return True

    async def claim(request):
        assert checks == enabled
        assert str(request.url) == f"{worker_env['CROSSCHECK_SITES_URL']}/worker/claim"
        assert request.headers["OAI-Sites-Authorization"] == (
            f"Bearer {worker_env['CROSSCHECK_SITES_TOKEN']}"
        )
        assert (
            request.headers["X-CrossCheck-Worker-Token"]
            == worker_env["CROSSCHECK_WORKER_TOKEN"]
        )
        for provider in ("gpt", "claude"):
            assert request.headers.get(f"X-CrossCheck-{provider}-Enabled") == (
                "1" if provider in enabled else None
            )
        claim_started.set()
        await asyncio.Future()

    async_client = httpx.AsyncClient

    def make_client(**kwargs):
        assert kwargs == {"trust_env": False, "follow_redirects": False}
        client = async_client(transport=httpx.MockTransport(claim), **kwargs)
        clients.append(client)
        return client

    monkeypatch.setattr(ChatGPTAuth, "get_access_token", gpt_auth)
    monkeypatch.setattr(ClaudeProvider, "verify_authentication", claude_auth)
    monkeypatch.setattr(httpx, "AsyncClient", make_client)

    task = asyncio.create_task(entrypoint.run(load_config(worker_env)))
    try:
        await asyncio.wait_for(claim_started.wait(), timeout=2)
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    assert len(clients) == (2 if "gpt" in enabled else 1)
    assert all(client.is_closed for client in clients)


@pytest.mark.parametrize(
    ("selection", "gpt_ok", "claude_ok"),
    [
        ("gpt", False, False),
        ("claude", False, False),
        ("gpt,claude", False, False),
        ("gpt,claude", True, False),
        ("gpt,claude", False, True),
    ],
)
def test_startup_continues_if_any_selected_provider_authenticates(
    monkeypatch, capsys, worker_env, selection, gpt_ok, claude_ok
):
    for name, value in worker_env.items():
        monkeypatch.setenv(name, value)
    monkeypatch.setenv("CROSSCHECK_PROVIDERS", selection)
    gpt_auth = AsyncMock(return_value=secrets.token_urlsafe(32))
    if not gpt_ok:
        gpt_auth.side_effect = AuthError(AuthErrorCode.LOGIN_REQUIRED)
    claude_auth = AsyncMock(return_value=claude_ok)
    run_worker = AsyncMock()
    monkeypatch.setattr(ChatGPTAuth, "get_access_token", gpt_auth)
    monkeypatch.setattr(ClaudeProvider, "verify_authentication", claude_auth)
    monkeypatch.setattr(entrypoint, "run_worker", run_worker)

    if gpt_ok or claude_ok:
        assert entrypoint.main([]) == 0
        assert set(run_worker.call_args.args[1]) == {Provider.GPT, Provider.CLAUDE}
    else:
        assert entrypoint.main([]) == 1
        run_worker.assert_not_called()
    assert claude_auth.await_count == ("claude" in selection)
    error = capsys.readouterr().err
    if not (gpt_ok or claude_ok):
        assert all(provider in error.lower() for provider in selection.split(","))
    assert worker_env["CROSSCHECK_SITES_TOKEN"] not in error
    assert worker_env["CROSSCHECK_WORKER_TOKEN"] not in error


def test_help_and_missing_config_do_not_start_worker(monkeypatch, capsys):
    monkeypatch.delenv("CROSSCHECK_TRUSTED_SITES_HOST", raising=False)
    run = AsyncMock()
    monkeypatch.setattr(entrypoint, "run", run)

    with pytest.raises(SystemExit) as result:
        entrypoint.main(["--help"])
    assert result.value.code == 0
    assert "CROSSCHECK_PROVIDERS" in capsys.readouterr().out
    assert entrypoint.main([]) == 2
    assert "CROSSCHECK_TRUSTED_SITES_HOST" in capsys.readouterr().err
    run.assert_not_called()


def test_cli_does_not_echo_unexpected_arguments_or_exception_details(
    monkeypatch, capsys, worker_env
):
    token = worker_env["CROSSCHECK_SITES_TOKEN"]
    monkeypatch.setattr(entrypoint, "load_config", lambda: load_config(worker_env))
    run = AsyncMock(side_effect=RuntimeError(token))
    monkeypatch.setattr(entrypoint, "run", run)

    with pytest.raises(SystemExit) as result:
        entrypoint.main([token])
    assert result.value.code == 2
    assert token not in capsys.readouterr().err
    run.assert_not_called()

    assert entrypoint.main([]) == 1
    assert token not in capsys.readouterr().err


@pytest.mark.asyncio
@pytest.mark.skipif(sys.platform == "win32", reason="POSIX SIGTERM handling")
async def test_sigterm_cancels_worker_and_runs_cleanup():
    program = """\
import asyncio
from app.worker import __main__ as entrypoint

async def run(_config):
    try:
        print("ready", flush=True)
        await asyncio.Future()
    finally:
        print("cleaned", flush=True)

entrypoint.load_config = lambda: None
entrypoint.run = run
raise SystemExit(entrypoint.main([]))
"""
    process = await asyncio.create_subprocess_exec(
        sys.executable, "-c", program, stdout=asyncio.subprocess.PIPE
    )
    assert process.stdout is not None
    try:
        assert await asyncio.wait_for(process.stdout.readline(), 5) == b"ready\n"
        process.terminate()
        stdout, _ = await asyncio.wait_for(process.communicate(), 5)
        assert stdout == b"cleaned\n"
        assert process.returncode == 130
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
