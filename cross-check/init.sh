#!/bin/bash
set +x
set -euo pipefail

case "${1:-both}" in
    -h|--help)
        printf '%s\n' '사용법: ./init.sh [both|claude|gpt|status|stop]' \
            '인자 없이 실행하면 Claude와 GPT를 모두 사용하는 Worker를 백그라운드에서 시작해요.'
        exit 0
        ;;
    both|claude|gpt|status|stop) ;;
    *) printf '%s\n' '사용법: ./init.sh [both|claude|gpt|status|stop]' >&2; exit 2 ;;
esac
if [[ $# -gt 1 ]]; then
    printf '%s\n' '사용법: ./init.sh [both|claude|gpt|status|stop]' >&2
    exit 2
fi

cd "$(dirname -- "${BASH_SOURCE[0]}")"
if [[ ! -x .venv/bin/python ]]; then
    printf '%s\n' '먼저 CrossCheck 폴더에서 uv sync --locked를 실행해 주세요.' >&2
    exit 1
fi

exec .venv/bin/python - "${1:-both}" <<'PY'
import fcntl
import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

from app.worker.config import WorkerConfigError, load_config


def process_identity(pid):
    return subprocess.run(
        ["/bin/ps", "-ww", "-p", str(pid), "-o", "lstart=", "-o", "command="],
        env={**os.environ, "LC_ALL": "C", "TZ": "UTC"},
        capture_output=True, text=True, check=False,
    ).stdout.strip()


def running_worker(path):
    if not path.exists():
        return None
    record = json.loads(path.read_text())
    if not isinstance(record, dict):
        raise ValueError
    pid = record["pid"]
    if type(pid) is not int or pid <= 1:
        raise ValueError
    if record["identity"] and process_identity(pid) == record["identity"]:
        return record
    return None


def read_token(env, name, service):
    if env.get(name):
        return env[name]
    keychain = subprocess.run(
        ["/usr/bin/security", "find-generic-password", "-a", "crosscheck-ai", "-s", service, "-w"],
        capture_output=True, text=True, check=False,
    )
    if keychain.returncode:
        raise SystemExit(f"키체인에서 {name}을(를) 읽을 수 없어요.")
    return keychain.stdout.rstrip("\n")


def start(provider, state, record_path):
    env = dict(os.environ)
    host = env.get("CROSSCHECK_TRUSTED_SITES_HOST") or "crosscheck-ai-private.royalelm256.chatgpt.site"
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
                print(f"{name} 계정의 추가 유료 사용을 껐으면 y를 입력해 주세요. ", end="", flush=True)
                agreed = terminal.readline().strip().lower() == "y"
        except OSError:
            agreed = False
        if not agreed:
            raise SystemExit(f"계정 설정을 확인한 뒤 다시 실행해 주세요. 비대화식 실행에는 {confirmation}=1이 필요해요.")
        env[confirmation] = "1"

    for name, kind in (("CROSSCHECK_SITES_TOKEN", "site"), ("CROSSCHECK_WORKER_TOKEN", "worker")):
        env[name] = read_token(env, name, f"{host}/crosscheck/{kind}")
    load_config(env)

    log_path = state / "worker.log"
    with log_path.open("ab") as log:
        child = subprocess.Popen(
            [sys.executable, "-m", "app.worker"], env=env, stdin=subprocess.DEVNULL,
            stdout=log, stderr=subprocess.STDOUT, start_new_session=True,
        )
    try:
        identity = process_identity(child.pid)
        if child.poll() is not None:
            raise SystemExit(f"Worker가 종료됐어요. 로그를 확인해 주세요. {log_path}")
        if not identity:
            raise OSError("Worker process identity is unavailable")
        temporary = record_path.with_suffix(".next")
        temporary.write_text(json.dumps({"pid": child.pid, "provider": provider, "identity": identity}))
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


def main(action):
    os.umask(0o077)
    state = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state") / "crosscheck"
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
        if action == "status":
            if current is None:
                raise SystemExit(f"실행 중인 Worker가 없어요. 로그 {state / 'worker.log'}")
            print(f"{current['provider']} Worker 실행 중이에요. PID {current['pid']}\n로그 {state / 'worker.log'}")
        elif action == "stop":
            if current is not None:
                try:
                    os.kill(current["pid"], signal.SIGTERM)
                except ProcessLookupError:
                    pass
                deadline = time.monotonic() + 10
                while running_worker(record_path) is not None:
                    if time.monotonic() >= deadline:
                        raise SystemExit(f"Worker가 아직 종료 중이에요. 로그 {state / 'worker.log'}")
                    time.sleep(0.2)
            record_path.unlink(missing_ok=True)
            print("Worker를 종료했어요." if current is not None else "실행 중인 Worker가 없어요.")
        elif current is None:
            start(action, state, record_path)
        elif current["provider"] == action:
            print(f"{action} Worker가 이미 실행 중이에요. PID {current['pid']}")
        else:
            raise SystemExit(f"{current['provider']} Worker가 실행 중이에요. 모델을 바꾸려면 ./init.sh stop을 먼저 실행해 주세요.")


try:
    main(sys.argv[1])
except WorkerConfigError as error:
    raise SystemExit(f"Worker 설정 오류. {error}") from None
except (KeyError, ValueError, OSError):
    raise SystemExit("Worker 상태 또는 키체인을 확인할 수 없어요.") from None
except KeyboardInterrupt:
    raise SystemExit(130) from None
PY
