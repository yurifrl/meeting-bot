#!/bin/sh
# A meeting can receive requests before it needs a graphical display.
start_speech() {
  # Keep one decoder warm for this desktop. No display, Google or model
  # credentials enter the speech worker. The Listener can cover a restart.
  (
    while true; do
      env -i HF_HOME=/opt/models HF_HUB_OFFLINE=1 FOLIO_DESKTOP_SPEECH=1 \
        /usr/local/lib/freefall/python/bin/python3 -IB /opt/folio/speech.py || :
      sleep 3
    done
  ) &
}

if [ "${1:-}" = "--external" ]; then
  set -eu
  umask 077
  mkdir -p -m 700 "$XDG_RUNTIME_DIR"
  start_speech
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
start_speech
bun /opt/folio/gateway.js
swaymsg exit
