#!/bin/sh
set -eu

if [ "$#" -gt 1 ]; then
    printf 'Usage: %s [config.toml]\n' "$0" >&2
    exit 2
fi

config_file=${1:-"${CODEX_HOME:-$HOME/.codex}/config.toml"}

update_notifications() {
    "$@" - "$config_file" <<'PY'
import copy
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
import tomllib


SETTINGS = {
    "notifications": [
        "async-question",
        "plan-mode-prompt",
        "approval-requested",
        "agent-turn-complete",
    ],
    "notification_method": "bel",
    "notification_condition": "always",
}
ASSIGNMENT = re.compile(r"""^[ \t]*(?P<key>[A-Za-z0-9_-]+|"(?:\\.|[^"\\])*"|'[^']*')[ \t]*=[ \t]*""")


def parse_if_complete(text):
    try:
        return tomllib.loads(text)
    except tomllib.TOMLDecodeError:
        return None


def add_or_update_settings(original, current):
    lines = original.splitlines(keepends=True)
    newline = "\r\n" if "\r\n" in original else "\n"
    start = end = len(lines)
    for index, line in enumerate(lines):
        if not line.lstrip().startswith("["):
            continue
        if parse_if_complete("".join(lines[:index])) is None:
            continue
        if start != len(lines):
            end = index
            break
        if parse_if_complete(line) == {"tui": {}}:
            start = index

    def setting_line(key):
        return f"{key} = {json.dumps(SETTINGS[key])}{newline}"

    if start == len(lines):
        suffix = newline if original and not original.endswith(newline * 2) else ""
        if original and not original.endswith(newline):
            suffix += newline
        return original + suffix + "[tui]" + newline + "".join(map(setting_line, SETTINGS))

    header = lines[start]
    if not header.endswith(newline):
        header += newline
    output = [*lines[:start], header]
    output.extend(setting_line(key) for key in SETTINGS if key not in current)

    index = start + 1
    while index < end:
        match = ASSIGNMENT.match(lines[index])
        key = next(iter(tomllib.loads(match["key"] + " = true"))) if match else None
        if key not in SETTINGS or current.get(key) == SETTINGS[key]:
            output.append(lines[index])
            index += 1
            continue
        if parse_if_complete("".join(lines[:index])) is None:
            output.append(lines[index])
            index += 1
            continue

        # Read a complete assignment so multi-line arrays are replaced as a unit.
        last = index
        while parse_if_complete("".join(lines[index:last + 1])) is None:
            last += 1
            if last == end:
                raise ValueError(f"could not locate the end of tui.{key}")

        # Preserve any inline comment after the old value.
        preceding = "".join(lines[index:last])
        comment = ""
        for offset, char in enumerate(lines[last]):
            if char == "#" and parse_if_complete(preceding + lines[last][:offset]) is not None:
                comment = " " + lines[last][offset:].rstrip("\r\n")
                break
        output.append(match[0] + json.dumps(SETTINGS[key]) + comment + newline)
        index = last + 1

    output.extend(lines[end:])
    return "".join(output)


def update(path):
    path = path.expanduser().resolve()
    previous = path.read_bytes() if path.exists() else None
    original = previous.decode("utf-8") if previous is not None else ""
    parsed = tomllib.loads(original)
    current = parsed.get("tui", {})
    if not isinstance(current, dict):
        raise ValueError("tui must be a TOML table")
    if all(current.get(key) == value for key, value in SETTINGS.items()):
        print(f"Already configured: {path}")
        return

    expected = copy.deepcopy(parsed)
    expected.setdefault("tui", {}).update(SETTINGS)
    revised = add_or_update_settings(original, current)
    if tomllib.loads(revised) != expected:
        raise ValueError("could not update the notification settings without changing other values")

    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".codex-tui-", dir=path.parent) as work:
        staged = Path(work) / "config.toml"
        staged.write_bytes(revised.encode("utf-8"))
        staged.chmod(stat.S_IMODE(path.stat().st_mode) if previous is not None else 0o600)
        if (path.read_bytes() if path.exists() else None) != previous:
            raise ValueError("the config changed during the update; run the script again")
        os.replace(staged, path)
    print(f"Updated Codex notification settings: {path}")


try:
    update(Path(sys.argv[1]))
except (OSError, ValueError) as exc:
    sys.exit(f"Could not update Codex config: {exc}")
PY
}

for interpreter in python3 python3.14 python3.13 python3.12 python3.11; do
    if command -v "$interpreter" >/dev/null 2>&1 &&
        "$interpreter" -c 'import tomllib' >/dev/null 2>&1; then
        update_notifications "$interpreter"
        exit
    fi
done

if command -v uv >/dev/null 2>&1 &&
    interpreter=$(uv --no-cache python find --offline --no-python-downloads --no-project '>=3.11' 2>/dev/null); then
    update_notifications "$interpreter"
    exit
fi

printf 'Python 3.11 or newer is required.\n' >&2
exit 1
