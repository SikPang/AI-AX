import argparse
import asyncio
import fcntl
import getpass
import json
import os
import signal
import stat
import subprocess
import sys
import time
import warnings
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory

import httpx

from app.auth.claude import default_claude_config_dir, validate_claude_profile
from app.auth.errors import AuthError
from app.auth.siwc import ChatGPTAuth
from app.providers.claude import ClaudeProvider, build_claude_env
from app.providers.claude_runtime import ClaudeRuntimeError, find_bundled_cli
from app.worker.config import WorkerConfigError, load_config, load_connection

_PROVIDERS = ("both", "claude", "gpt")
_DEFAULT_HOST = "crosscheck-ai-private.royalelm256.chatgpt.site"
_TOKEN_KINDS = (
    ("CROSSCHECK_SITES_TOKEN", "site"),
    ("CROSSCHECK_WORKER_TOKEN", "worker"),
)


def process_identity(pid):
    return subprocess.run(
        ["/bin/ps", "-ww", "-p", str(pid), "-o", "lstart=", "-o", "command="],
        env={**os.environ, "LC_ALL": "C", "TZ": "UTC"},
        capture_output=True,
        text=True,
        check=False,
    ).stdout.strip()


def running_worker(path):
    if not path.exists():
        return None
    record = json.loads(path.read_text())
    if not isinstance(record, dict):
        raise TypeError
    pid = record["pid"]
    if type(pid) is not int or pid <= 1:
        raise ValueError
    if record["identity"] and process_identity(pid) == record["identity"]:
        return record
    return None


def prompt_token(name):
    try:
        with open("/dev/tty", "w") as terminal, warnings.catch_warnings():
            warnings.simplefilter("error", getpass.GetPassWarning)
            return getpass.getpass(f"{name} 입력: ", stream=terminal)
    except (OSError, EOFError, getpass.GetPassWarning):
        raise SystemExit(f"환경 변수에 {name}을(를) 설정해 주세요.") from None


def read_token(env, stored, platform, name, service):
    if value := env.get(name) or stored.get(name):
        return value
    if platform == "wsl":
        return prompt_token(name)
    keychain = subprocess.run(
        [
            "/usr/bin/security",
            "find-generic-password",
            "-a",
            "crosscheck-ai",
            "-s",
            service,
            "-w",
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    if keychain.returncode == 0:
        return keychain.stdout.rstrip("\n")
    return prompt_token(name)


def load_device_tokens(state, host):
    path = state / "credentials.json"
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return {}
    with os.fdopen(fd, "rb") as file:
        info = os.fstat(file.fileno())
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_nlink != 1
            or info.st_uid != os.getuid()
            or stat.S_IMODE(info.st_mode) != 0o600
        ):
            raise SystemExit(f"토큰 파일에 소유자 전용 권한(0600)이 필요해요. {path}")
        raw = file.read(8193)
    if len(raw) > 8192:
        raise ValueError
    data = json.loads(raw)
    if not isinstance(data, dict) or data.keys() != {
        "host",
        *(name for name, _ in _TOKEN_KINDS),
    }:
        raise ValueError
    if not all(isinstance(value, str) for value in data.values()):
        raise ValueError
    return data if data["host"] == host else {}


def configure_device(state):
    host = os.environ.get("CROSSCHECK_TRUSTED_SITES_HOST") or _DEFAULT_HOST
    tokens = {
        name: os.environ.get(name) or prompt_token(name) for name, _ in _TOKEN_KINDS
    }
    load_connection(
        {
            **tokens,
            "CROSSCHECK_TRUSTED_SITES_HOST": host,
            "CROSSCHECK_SITES_URL": f"https://{host}",
        }
    )
    path = state / "credentials.json"
    with NamedTemporaryFile(
        mode="w", encoding="utf-8", dir=state, delete_on_close=False
    ) as file:
        json.dump({"host": host, **tokens}, file)
        file.flush()
        os.fsync(file.fileno())
        os.replace(file.name, path)
    print(f"이 기기의 CrossCheck 토큰을 저장했어요. {path}")


def start(provider, platform, state, record_path):
    env = dict(os.environ)
    host = env.get("CROSSCHECK_TRUSTED_SITES_HOST") or _DEFAULT_HOST
    env["CROSSCHECK_TRUSTED_SITES_HOST"] = host
    env["CROSSCHECK_SITES_URL"] = f"https://{host}"
    env["CROSSCHECK_PROVIDERS"] = "claude,gpt" if provider == "both" else provider
    confirmations = {
        "claude": "CROSSCHECK_CLAUDE_USAGE_CREDITS_DISABLED",
        "gpt": "CROSSCHECK_GPT_PLAN_CREDITS_DISABLED",
    }
    for name in env["CROSSCHECK_PROVIDERS"].split(","):
        confirmation = confirmations[name]
        if env.get(confirmation) == "1":
            continue
        try:
            with open("/dev/tty") as terminal:
                print(
                    f"{name} 계정의 추가 유료 사용을 껐으면 y를 입력해 주세요. ",
                    end="",
                    flush=True,
                )
                agreed = terminal.readline().strip().lower() == "y"
        except OSError:
            agreed = False
        if not agreed:
            raise SystemExit(
                f"계정 설정을 확인한 뒤 다시 실행해 주세요. 비대화식 실행에는 {confirmation}=1이 필요해요."
            )
        env[confirmation] = "1"

    stored = (
        load_device_tokens(state, host)
        if not all(env.get(name) for name, _ in _TOKEN_KINDS)
        else {}
    )
    for name, kind in _TOKEN_KINDS:
        env[name] = read_token(env, stored, platform, name, f"{host}/crosscheck/{kind}")
    load_config(env)

    log_path = state / "worker.log"
    with log_path.open("ab") as log:
        child = subprocess.Popen(
            [sys.executable, "-m", "app.worker"],
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
    try:
        identity = process_identity(child.pid)
        if child.poll() is not None:
            raise SystemExit(f"Worker가 종료됐어요. 로그를 확인해 주세요. {log_path}")
        if not identity:
            raise OSError("Worker process identity is unavailable")
        temporary = record_path.with_suffix(".next")
        temporary.write_text(
            json.dumps({"pid": child.pid, "provider": provider, "identity": identity})
        )
        temporary.replace(record_path)
    except (OSError, KeyboardInterrupt):
        child.terminate()
        try:
            child.wait(timeout=10)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()
        raise
    print(f"{provider} Worker 시작 요청을 보냈어요. PID {child.pid}\n로그 {log_path}")


async def login_gpt():
    async def show_login_url(url):
        print(
            f"아래 주소를 현재 기기의 브라우저에서 열어 ChatGPT에 로그인해 주세요.\n{url}",
            flush=True,
        )
        return True

    async with httpx.AsyncClient(trust_env=False, follow_redirects=False) as client:
        try:
            enabled = await ChatGPTAuth(client, open_browser=show_login_url).sign_in()
        except AuthError as error:
            raise SystemExit(f"GPT 로그인 실패 ({error.code}).") from None
    if not enabled:
        raise SystemExit(
            "이 ChatGPT 계정에서 CrossCheck에 필요한 구독 권한을 받지 못했어요."
        )
    print("GPT 구독 로그인을 저장했어요.")


def login(provider):
    if provider in ("both", "claude"):
        config_dir = default_claude_config_dir()
        config_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        validate_claude_profile(config_dir)
        with TemporaryDirectory(prefix="crosscheck-claude-login-") as directory:
            result = subprocess.run(
                [str(find_bundled_cli()), "auth", "login", "--claudeai"],
                cwd=directory,
                env=build_claude_env(os.environ, config_dir),
                check=False,
            )
        if result.returncode or not asyncio.run(
            ClaudeProvider(config_dir).verify_authentication()
        ):
            raise SystemExit("Claude 개인 구독 로그인을 확인할 수 없어요.")
        print("Claude 구독 로그인을 저장했어요.")
    if provider in ("both", "gpt"):
        asyncio.run(login_gpt())


def manage(action, platform):
    state = (
        Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state")
        / "crosscheck"
    )
    state.mkdir(parents=True, exist_ok=True)
    info = state.stat()
    if info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise SystemExit(f"Worker 상태 폴더에 소유자 전용 권한이 필요해요. {state}")
    record_path = state / "worker.json"
    with (state / "worker.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SystemExit("다른 Worker 관리 명령이 실행 중이에요.") from None
        current = running_worker(record_path)
        if action == "setup":
            if current is not None:
                raise SystemExit(
                    f"토큰을 바꾸려면 ./init_{platform}.sh stop을 먼저 실행해 주세요."
                )
            configure_device(state)
        elif action == "status":
            if current is None:
                raise SystemExit(
                    f"실행 중인 Worker가 없어요. 로그 {state / 'worker.log'}"
                )
            print(
                f"{current['provider']} Worker 실행 중이에요. PID {current['pid']}\n로그 {state / 'worker.log'}"
            )
        elif action == "stop":
            if current is not None:
                try:
                    os.kill(current["pid"], signal.SIGTERM)
                except ProcessLookupError:
                    pass
                deadline = time.monotonic() + 10
                while running_worker(record_path) is not None:
                    if time.monotonic() >= deadline:
                        raise SystemExit(
                            f"Worker가 아직 종료 중이에요. 로그 {state / 'worker.log'}"
                        )
                    time.sleep(0.2)
            record_path.unlink(missing_ok=True)
            print(
                "Worker를 종료했어요."
                if current is not None
                else "실행 중인 Worker가 없어요."
            )
        elif current is None:
            start(action, platform, state, record_path)
        elif current["provider"] == action:
            print(f"{action} Worker가 이미 실행 중이에요. PID {current['pid']}")
        else:
            raise SystemExit(
                f"{current['provider']} Worker가 실행 중이에요. 모델을 바꾸려면 ./init_{platform}.sh stop을 먼저 실행해 주세요."
            )


def main(argv=None):
    invocation = sys.argv[1:] if argv is None else argv
    if not invocation or invocation[0] not in ("mac", "wsl"):
        raise SystemExit("./init_mac.sh 또는 ./init_wsl.sh로 실행해 주세요.")
    platform, *args = invocation
    parser = argparse.ArgumentParser(prog=f"./init_{platform}.sh")
    actions = (*_PROVIDERS, "setup", "login", "status", "stop")
    parser.add_argument("action", nargs="?", default="both", choices=actions)
    parser.add_argument("provider", nargs="?", choices=_PROVIDERS)
    cli = parser.parse_args(args)
    if cli.provider is not None and cli.action != "login":
        parser.error("두 번째 인자는 login 명령에서만 사용할 수 있어요.")

    os.umask(0o077)
    try:
        if cli.action == "login":
            login(cli.provider or "both")
        else:
            manage(cli.action, platform)
    except WorkerConfigError as error:
        raise SystemExit(f"Worker 설정 오류. {error}") from None
    except ClaudeRuntimeError as error:
        raise SystemExit(
            f"Claude 실행 환경을 확인할 수 없어요 ({error.code})."
        ) from None
    except (KeyError, TypeError, ValueError, OSError):
        raise SystemExit("Worker 상태나 인증 환경을 확인할 수 없어요.") from None
    except KeyboardInterrupt:
        raise SystemExit(130) from None


if __name__ == "__main__":
    main()
