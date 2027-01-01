import argparse
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path, PureWindowsPath


SOURCE = Path(__file__).resolve().parent
EVENT_TIMEOUTS = {"UserPromptSubmit": 25, "Stop": 575, "Interrupt": 3}
SCRIPTS = ("deep_review_hook.py", "review_gate.py", "review_usage.py")
WINDOWS_HOME_COMMAND = (
    "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); "
    "if ($env:CODEX_HOME) { [Console]::WriteLine($env:CODEX_HOME) } "
    "elseif ($env:USERPROFILE) { [Console]::WriteLine((Join-Path $env:USERPROFILE '.codex')) }"
)


def write_atomic(path, content):
    with tempfile.TemporaryDirectory(prefix=".deep-review-", dir=path.parent) as stage:
        temporary = Path(stage) / path.name
        temporary.write_bytes(content)
        temporary.replace(path)


def is_previous_deep_review(handler):
    if handler.get("type") != "command":
        return False
    try:
        args = shlex.split(handler["command"])
    except (KeyError, ValueError, TypeError):
        return False
    if len(args) == 9 and args[0].lower() == "wsl.exe" and args[1] == "--distribution" and args[3] == "--exec":
        script = "windows_bridge.py"
        args = args[4:]
    elif len(args) in (4, 5):
        script = "deep_review_hook.py"
    else:
        return False
    return (re.fullmatch(r"python3(?:\.\d+)?", Path(args[0]).name) is not None
            and args[1] == "-B" and Path(args[3]).name == "codex"
            and Path(args[2]).parts[-3:] == ("hooks", "deep-review", script))


def updated_hooks(config_path, original, command):
    config = json.loads(original) if original is not None else {}
    if not isinstance(config, dict) or not isinstance(config.get("hooks", {}), dict):
        raise ValueError(f"훅 설정은 JSON 객체여야 해요. {config_path}")

    changed = False
    hooks = config.setdefault("hooks", {})
    for event, timeout in EVENT_TIMEOUTS.items():
        groups = hooks.get(event, [])
        if not isinstance(groups, list):
            raise ValueError(f"{event} 훅 설정은 목록이어야 해요. {config_path}")

        replacement = {"hooks": [{"type": "command", "command": command, "timeout": timeout}]}
        preserved = []
        already_installed = False
        for group in groups:
            handlers = group.get("hooks") if isinstance(group, dict) else None
            if not isinstance(handlers, list) or not all(isinstance(handler, dict) for handler in handlers):
                raise ValueError(f"{event} 훅 그룹 형식이 잘못됐어요. {config_path}")
            if group == replacement and not already_installed:
                preserved.append(group)
                already_installed = True
                continue
            remaining = [handler for handler in handlers if not is_previous_deep_review(handler)]
            if len(remaining) == len(handlers):
                preserved.append(group)
            elif remaining:
                preserved.append(dict(group, hooks=remaining))

        if not already_installed:
            preserved.append(replacement)
        hooks[event] = preserved
        changed |= preserved != groups

    if not changed:
        return original
    return (json.dumps(config, indent=2, ensure_ascii=False) + "\n").encode("utf-8")


def windows_codex_home(override):
    if override is None:
        powershell = shutil.which("powershell.exe")
        if not powershell:
            raise ValueError("Windows PowerShell을 찾지 못했어요. --windows-codex-home으로 경로를 지정해 주세요.")
        override = subprocess.check_output(
            [powershell, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", WINDOWS_HOME_COMMAND],
            encoding="utf-8",
        ).rstrip("\r\n")
    if not PureWindowsPath(override).is_absolute():
        raise ValueError("Windows Codex 설정 폴더를 Windows 절대 경로로 지정해 주세요.")
    path = subprocess.check_output(["/usr/bin/wslpath", "-a", "-u", override], text=True).rstrip("\n")
    if not Path(path).is_absolute():
        raise ValueError("Windows Codex 설정 폴더를 Ubuntu 경로로 변환하지 못했어요.")
    return Path(path)


def windows_command(args):
    quoted = []
    for arg in map(str, args):
        # The hook can run under either Windows PowerShell or cmd.exe.
        if any(character in arg for character in '"%!$`\r\n'):
            raise ValueError("WSL 배포판 이름 또는 설치 경로에 Windows 셸의 확장 문자가 있어요.")
        quoted.append(arg if re.fullmatch(r"[A-Za-z0-9_./+-]+", arg) else f'"{arg}"')
    return " ".join(quoted)


def install(platform, windows_home):
    codex_bin = shutil.which("codex")
    if not codex_bin or not shutil.which("git"):
        raise ValueError("git과 Codex CLI가 필요해요.")
    codex_bin = Path(codex_bin).absolute()
    probe = subprocess.run(
        [codex_bin, "exec", "-s", "read-only", "review", "--disable", "hooks", "--json", "--help"],
        stdout=subprocess.DEVNULL,
    )
    if probe.returncode != 0:
        raise ValueError("JSON 리뷰를 지원하는 Codex CLI로 업데이트해 주세요.")

    codex_home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex").resolve()
    hook_dir = codex_home / "hooks" / "deep-review"
    python = Path(sys.executable).absolute()
    if platform == "wsl":
        distro = os.environ.get("WSL_DISTRO_NAME")
        if not distro:
            raise ValueError("Windows에서 훅을 실행할 Ubuntu WSL 배포판 안에서 설치해 주세요.")
        command = windows_command(("wsl.exe", "--distribution", distro, "--exec", python, "-B",
                                   hook_dir / "windows_bridge.py", codex_bin, codex_home))
        config_home = windows_codex_home(windows_home)
        if config_home.resolve() == codex_home:
            raise ValueError("Windows와 Ubuntu Codex 설정 폴더를 각각 지정해 주세요.")
        scripts = (*SCRIPTS, "windows_bridge.py")
    else:
        command = shlex.join(map(str, (python, "-B", hook_dir / "deep_review_hook.py", codex_bin, codex_home)))
        config_home = codex_home
        scripts = SCRIPTS

    config_path = config_home / "hooks.json"
    original = config_path.read_bytes() if config_path.exists() else None
    new_config = updated_hooks(config_path, original, command)
    contents = {name: (SOURCE / name).read_bytes() for name in scripts}

    config_home.mkdir(parents=True, exist_ok=True)
    hook_dir.mkdir(parents=True, exist_ok=True)
    for name, content in contents.items():
        installed = hook_dir / name
        if not installed.is_file() or installed.read_bytes() != content:
            write_atomic(installed, content)
    if new_config != original:
        if original is not None:
            write_atomic(config_path.with_suffix(".json.bak"), original)
        write_atomic(config_path.resolve(), new_config)

    print(f"훅 설치 완료 · {hook_dir}")
    print(f"설정 파일 · {config_path}")
    if platform == "wsl":
        print("새 훅이라면 Windows Codex에서 /hooks를 열고 확인한 뒤 승인해 주세요.")
    else:
        print("새 훅이라면 Codex에서 /hooks를 열고 확인한 뒤 승인해 주세요.")


def main():
    parser = argparse.ArgumentParser(description="Codex 심층 검수 훅을 설치해요.")
    parser.add_argument("platform", choices=("mac", "wsl"))
    parser.add_argument("--windows-codex-home", metavar="WINDOWS_PATH")
    args = parser.parse_args()
    if args.platform == "mac" and args.windows_codex_home is not None:
        parser.error("--windows-codex-home은 WSL 설치에서만 사용할 수 있어요.")
    os.umask(0o077)
    try:
        install(args.platform, args.windows_codex_home)
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        sys.exit(f"오류: 설치를 완료하지 못했어요. {exc}")


if __name__ == "__main__":
    main()
