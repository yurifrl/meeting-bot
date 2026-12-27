#!/bin/bash
# Run as the command in a fresh, offline lab container. Use only its virtual display.
set -euo pipefail
[[ $(ls /sys/class/net) == lo && $DISPLAY == :99 && ! -e /tmp/.X99-lock ]] || {
  echo "Start a new lab container with --network none." >&2
  exit 1
}
case $(uname -m) in
  aarch64) machine=183 ;;
  x86_64) machine=62 ;;
  *) exit 1 ;;
esac
check_native() {
  # ELF e_machine is a 16-bit integer at byte 18 on both supported platforms.
  [[ $(od -An -j18 -N2 -tu2 "$1") -eq $machine ]] || {
    echo "Wrong architecture for $1" >&2
    exit 1
  }
  echo "$1 is native $(uname -m)"
}

bash /opt/folio/lab.sh >/tmp/lab.log 2>&1 &
lab=$!
for _ in {1..100}; do
  if [[ $(pactl get-default-source 2>/dev/null) == meeting.monitor ]]; then break; fi
  kill -0 "$lab" 2>/dev/null || { cat /tmp/lab.log; exit 1; }
  sleep .2
done
[[ $(pactl get-default-source) == meeting.monitor ]]
xdotool getdisplaygeometry

if [[ $# == 0 ]]; then set -- opensky freefall; fi
for app in "$@"; do
  case "$app" in
    opensky)
      check_native /usr/local/bin/opensky
      opensky --ozone-platform=x11 --disable-gpu --disable-dev-shm-usage >/tmp/opensky.log 2>&1 &
      timeout 30 xdotool search --sync --onlyvisible --name '^Opensky$' >/dev/null || {
        cat /tmp/opensky.log
        exit 1
      }
      echo "OpenSky window visible"
      ;;
    freefall)
      check_native /usr/local/lib/freefall/usr/bin/freefall-linux
      check_native /usr/local/lib/freefall/python/bin/python3
      freefall brain --only-named-hosted --provider fake:demo --stt fake:demo >/tmp/brain.log 2>&1 &
      brain=$!
      for _ in {1..100}; do
        grep -q 'brain listening' /tmp/brain.log && break
        kill -0 "$brain" 2>/dev/null || { cat /tmp/brain.log; exit 1; }
        sleep .2
      done
      grep 'brain listening.*provider=fake:demo' /tmp/brain.log
      timeout 30 freefall client --yes --mode dry-run --text "Describe this desktop" --seconds 10 \
        2>&1 | tee /tmp/client.log
      [[ $(grep -c 'ok=true' /tmp/client.log) -eq 5 ]]
      ;;
    *) echo "Unknown agent $app" >&2; exit 1 ;;
  esac
done
