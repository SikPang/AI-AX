import json
import os
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from app.worker import launcher
from app.worker.config import WorkerConfigError

SITE_TOKEN = "fixture-site-token"
WORKER_TOKEN = "a" * 64


@pytest.fixture
def state(tmp_path, monkeypatch):
    monkeypatch.setenv("XDG_STATE_HOME", str(tmp_path))
    monkeypatch.delenv("CROSSCHECK_TRUSTED_SITES_HOST", raising=False)
    monkeypatch.setenv("CROSSCHECK_SITES_TOKEN", SITE_TOKEN)
    monkeypatch.setenv("CROSSCHECK_WORKER_TOKEN", WORKER_TOKEN)
    directory = tmp_path / "crosscheck"
    directory.mkdir(mode=0o700)
    return directory


def test_setup_saves_tokens_for_this_host_only(state, capsys):
    launcher.manage("setup", "wsl")
    path = state / "credentials.json"
    assert path.stat().st_mode & 0o777 == 0o600
    assert (
        launcher.load_device_tokens(state, launcher._DEFAULT_HOST)[
            "CROSSCHECK_WORKER_TOKEN"
        ]
        == WORKER_TOKEN
    )
    assert launcher.load_device_tokens(state, "other.chatgpt.site") == {}
    output = capsys.readouterr().out
    assert SITE_TOKEN not in output and WORKER_TOKEN not in output

    path.chmod(0o644)
    with pytest.raises(SystemExit, match="0600"):
        launcher.load_device_tokens(state, launcher._DEFAULT_HOST)


def test_invalid_setup_keeps_existing_tokens(state, monkeypatch):
    launcher.manage("setup", "wsl")
    monkeypatch.setenv("CROSSCHECK_WORKER_TOKEN", "invalid")
    with pytest.raises(WorkerConfigError):
        launcher.manage("setup", "wsl")
    assert (
        launcher.load_device_tokens(state, launcher._DEFAULT_HOST)[
            "CROSSCHECK_WORKER_TOKEN"
        ]
        == WORKER_TOKEN
    )


@pytest.mark.parametrize("platform", ["mac", "wsl"])
def test_worker_start_reuses_device_tokens_and_prefers_explicit_environment(
    state, platform, monkeypatch
):
    launcher.manage("setup", platform)
    monkeypatch.delenv("CROSSCHECK_SITES_TOKEN")
    monkeypatch.setenv("CROSSCHECK_WORKER_TOKEN", "b" * 64)
    monkeypatch.setenv("CROSSCHECK_CLAUDE_USAGE_CREDITS_DISABLED", "1")
    monkeypatch.setenv("CROSSCHECK_GPT_PLAN_CREDITS_DISABLED", "1")
    monkeypatch.setattr(launcher, "prompt_token", Mock(side_effect=AssertionError))
    monkeypatch.setattr(launcher, "process_identity", lambda _: "worker-identity")
    popen = Mock(return_value=SimpleNamespace(pid=222, poll=lambda: None))
    monkeypatch.setattr(launcher.subprocess, "Popen", popen)

    launcher.manage("both", platform)

    env = popen.call_args.kwargs["env"]
    assert env["CROSSCHECK_PROVIDERS"] == "claude,gpt"
    assert env["CROSSCHECK_SITES_TOKEN"] == SITE_TOKEN
    assert env["CROSSCHECK_WORKER_TOKEN"] == "b" * 64
    record = json.loads((state / "worker.json").read_text())
    assert record == {"pid": 222, "provider": "both", "identity": "worker-identity"}


def test_wsl_prompts_instead_of_using_keychain(monkeypatch):
    prompt = Mock(return_value=WORKER_TOKEN)
    monkeypatch.setattr(launcher, "prompt_token", prompt)
    monkeypatch.setattr(launcher.subprocess, "run", Mock(side_effect=AssertionError))
    name = "CROSSCHECK_WORKER_TOKEN"
    assert launcher.read_token({}, {}, "wsl", name, "unused") == WORKER_TOKEN
    prompt.assert_called_once_with(name)


def test_login_stores_profiles_for_both_models(tmp_path, monkeypatch):
    profile = tmp_path / "claude"
    monkeypatch.setattr(launcher, "default_claude_config_dir", lambda: profile)
    monkeypatch.setattr(launcher, "find_bundled_cli", lambda: Path("/fixture/claude"))
    monkeypatch.setenv("ANTHROPIC_API_KEY", "unused-api-key")
    verify = AsyncMock(return_value=True)
    monkeypatch.setattr(launcher.ClaudeProvider, "verify_authentication", verify)
    gpt = AsyncMock()
    monkeypatch.setattr(launcher, "login_gpt", gpt)

    def run(args, cwd, env, check):
        assert args == ["/fixture/claude", "auth", "login", "--claudeai"]
        assert Path(cwd).is_dir()
        assert env["CLAUDE_CONFIG_DIR"] == str(profile)
        assert "ANTHROPIC_API_KEY" not in env
        return SimpleNamespace(returncode=0)

    monkeypatch.setattr(launcher.subprocess, "run", run)
    launcher.login("both")

    assert profile.stat().st_mode & 0o777 == 0o700
    assert profile.stat().st_uid == os.getuid()
    verify.assert_awaited_once()
    gpt.assert_awaited_once()
