#!/bin/bash
set -eu
cd "$(dirname "$0")"
mkdir -p .local
chmod 700 .local
export HF_HOME="$PWD/.local/hf" HF_HUB_OFFLINE=1
unset STUDIO_DB BIND SPEECH TRANSCRIBER MODEL
if ! test -f .local/db/PG_VERSION; then
 initdb -D .local/db -U studio --auth-local=trust --auth-host=reject -E UTF8 --locale=C
fi
if ! bun -e 'import {db} from "./db.js"; await db`select 1`; await db.close()' 2>/dev/null; then
 command -v pg_ctl >/dev/null || { echo "PostgreSQL 18 is offline. Add its bin directory to PATH." >&2; exit 1; }
 pg_ctl -D .local/db -l "$PWD/.local/db.log" -o "-k $PWD/.local -h '' -p 54982" start
fi
if [[ -f .local/studio.pid ]] && kill -0 "$(cat .local/studio.pid)" 2>/dev/null; then
 echo "Already running at http://127.0.0.1:4781"
 exit 0
fi
echo "$$" > .local/studio.pid
cleanup() {
 for child in $(jobs -pr); do kill "$child" 2>/dev/null || true; done
 wait || true
 : > .local/studio.pid
}
trap cleanup EXIT
trap 'exit 0' TERM INT
bun build web/vnc.js --target browser --outdir .local/assets
FOLIO_LOCAL=1 FOLIO_MAIN_PORT=14782 bun server.js &
server=$!
sleep 1
kill -0 "$server"
for role in transcriber workspace desktop; do bun worker.js "$role" & done
if test -x .local/venv/bin/python; then .local/venv/bin/python speech.py & fi
echo 'http://127.0.0.1:4781'
wait "$server"
