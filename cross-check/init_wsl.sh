#!/bin/sh
set +x
exec /bin/sh "$(dirname -- "$0")/scripts/launch_worker.sh" wsl "$@"
