#!/bin/sh
# A meeting can receive requests before it needs a graphical display.
if [ "${1:-}" = "--external" ]; then
  set -eu
  umask 077
  mkdir -p -m 700 "$XDG_RUNTIME_DIR"
  exec bun /opt/folio/gateway.js --external
fi

if [ "${1:-}" = "--test" ]; then
  set -eu
  tries=0
  while [ "$tries" -lt 150 ]; do
    tries=$((tries + 1))
    for ipc in "$XDG_RUNTIME_DIR"/sway-ipc.*.sock; do
      [ -S "$ipc" ] || continue
      for display in "$XDG_RUNTIME_DIR"/wayland-*; do
        [ -S "$display" ] || continue
        export SWAYSOCK="$ipc" WAYLAND_DISPLAY="${display##*/}"
        exec /usr/local/lib/freefall/python/bin/python3 -EB /opt/folio/test_agent.py --sway SwayTest
      done
    done
    sleep 0.2
  done
  exit 1
fi

# Standalone images start an embedded gateway from the Sway hook.
[ -n "${FOLIO_DESKTOP_KEY:-}" ] || exit 0
bun /opt/folio/gateway.js
swaymsg exit
