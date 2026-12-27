#!/bin/bash
set -eu
bash /opt/folio/boot.sh &
desktop=$!
for i in {1..60}; do
  kill -0 "$desktop" || exit 1
  if (echo >/dev/tcp/127.0.0.1/8080) 2>/dev/null; then
    exec bun /opt/folio/smoke.js
  fi
  sleep 0.5
done
exit 1
