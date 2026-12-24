#!/bin/bash
set -eu
cd "$(dirname "$0")"
pid=$(cat .local/studio.pid 2>/dev/null || true)
if [[ $pid =~ ^[0-9]+$ ]] && [[ "$(ps -p "$pid" -o command=)" == "bash start.sh" ]]; then
 kill -TERM "$pid"
 for i in {1..50}; do test -s .local/studio.pid || break; sleep .1; done
fi
if ! command -v pg_ctl >/dev/null; then echo "pg_ctl unavailable. Leaving the private Postgres instance running."; exit 0; fi
if pg_ctl -D .local/db status >/dev/null; then pg_ctl -D .local/db stop -m fast; fi
