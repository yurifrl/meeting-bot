#!/bin/bash
set -eu
bash /opt/folio/boot.sh --desktop-only &
desktop=$!
/opt/folio/start-gateway.sh --external &
gateway=$!
for i in {1..60}; do
  kill -0 "$desktop" && kill -0 "$gateway" || exit 1
  if (echo >/dev/tcp/127.0.0.1/8080) 2>/dev/null; then
    bun /opt/folio/smoke.js --lazy
    # Both architectures must load the bundled decoder without network access.
    python3 -B /opt/folio/test_speech.py
    python3 -B /opt/folio/test_debugger.py
    bun test /opt/folio/debug-audio.test.js
    bun -e 'for (let i = 0; i < 100; i++) {
      const res = await fetch("http://127.0.0.1:4783/", {method:"POST",body:new Uint8Array(0)}).catch(()=>null);
      if (res?.status === 413) process.exit(0);
      await Bun.sleep(200);
    } process.exit(1)'
    /opt/folio/start-gateway.sh --test
    grep -q 'Freefall checked' "$HOME/Meeting notes.txt"
    exit 0
  fi
  sleep 0.5
done
exit 1
