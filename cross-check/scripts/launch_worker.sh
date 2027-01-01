#!/bin/sh
set +x
set -eu

platform=$1
shift
action=${1:-}

case "$action" in
    -h|--help)
        printf '%s\n' "사용법: ./init_${platform}.sh [both|claude|gpt|setup|login [both|claude|gpt]|status|stop]" \
            '인자 없이 실행하면 Claude와 GPT를 모두 사용하는 Worker를 백그라운드에서 시작해요.'
        exit 0
        ;;
esac

install_uv() (
    installer=$(mktemp "${TMPDIR:-/tmp}/crosscheck-uv.XXXXXX")
    trap 'rm -f -- "$installer"' EXIT

    if command -v curl >/dev/null 2>&1; then
        curl -fsSL --proto '=https' --proto-redir '=https' -o "$installer" https://astral.sh/uv/install.sh
    elif command -v wget >/dev/null 2>&1; then
        wget --https-only -qO "$installer" https://astral.sh/uv/install.sh
    else
        printf '%s\n' 'uv를 내려받으려면 curl 또는 wget이 필요해요.' >&2
        exit 1
    fi

    UV_INSTALL_DIR="$uv_bin_dir" UV_NO_MODIFY_PATH=1 /bin/sh "$installer"
)

CDPATH= cd -- "$(dirname -- "$0")/.."

if [ ! -x .venv/bin/python ] || { [ "$action" != status ] && [ "$action" != stop ]; }; then
    if ! command -v uv >/dev/null 2>&1; then
        uv_bin_dir=${XDG_BIN_HOME:-"$HOME/.local/bin"}
        export PATH="$uv_bin_dir:$PATH"
        if ! command -v uv >/dev/null 2>&1; then
            install_uv
        fi
    fi

    UV_PROJECT_ENVIRONMENT=.venv uv sync --locked --no-dev --inexact
fi

exec .venv/bin/python -m app.worker.launcher "$platform" "$@"
