#!/bin/sh
# Kubernetes starts the gateway separately. Its startup probe bounds the wait.
if [ "${1:-}" = "--external" ] || [ "${1:-}" = "--test" ]; then
  set -eu
  tries=0
  while [ "$tries" -lt 150 ]; do
    tries=$((tries + 1))
    for ipc in "$XDG_RUNTIME_DIR"/sway-ipc.*.sock; do
      [ -S "$ipc" ] || continue
      for display in "$XDG_RUNTIME_DIR"/wayland-*; do
        [ -S "$display" ] || continue
        export SWAYSOCK="$ipc" WAYLAND_DISPLAY="${display##*/}"
        if [ "$1" = "--test" ]; then
          exec /usr/local/lib/freefall/python/bin/python3 -EB /opt/folio/test_agent.py --sway SwayTest
        fi
        exec bun /opt/folio/gateway.js
      done
    done
    sleep 0.2
  done
  exit 1
fi

# The Sway hook starts an embedded gateway only in single-container tests.
[ -n "${FOLIO_DESKTOP_KEY:-}" ] || exit 0
bun /opt/folio/gateway.js
swaymsg exit
