#!/bin/bash
set +x
set -euo pipefail

case "${1:-}" in
    -h|--help)
        printf '%s\n' '사용법: ./init_wsl.sh [both|claude|gpt|setup|login [both|claude|gpt]|status|stop]' \
            '인자 없이 실행하면 Claude와 GPT를 모두 사용하는 Worker를 백그라운드에서 시작해요.'
        exit 0
        ;;
esac

cd "$(dirname -- "${BASH_SOURCE[0]}")"
if [[ ! -x .venv/bin/python ]]; then
    printf '%s\n' '먼저 CrossCheck 폴더에서 uv sync --locked를 실행해 주세요.' >&2
    exit 1
fi

exec .venv/bin/python -m app.worker.launcher wsl "$@"
