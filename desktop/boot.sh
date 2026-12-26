set -eu
mkdir -p -m 700 "$XDG_RUNTIME_DIR"
umask 077
if [ -n "${FOLIO_VNC_PASSWORD:-}" ]; then
  printf '%s\n' "$FOLIO_VNC_PASSWORD" | tigervncpasswd -f > "$XDG_RUNTIME_DIR/vnc"
  unset FOLIO_VNC_PASSWORD
  mode=standalone
else
  python3 -c 'import secrets; print(secrets.token_hex(4))' > "$XDG_RUNTIME_DIR/pass"
  tigervncpasswd -f < "$XDG_RUNTIME_DIR/pass" > "$XDG_RUNTIME_DIR/vnc"
  mode=lab
fi
# One X server provides both the display and its loopback-only VNC endpoint.
Xtigervnc "$DISPLAY" -geometry 1280x720 -depth 24 -nolisten tcp -noreset \
  -localhost -AlwaysShared -rfbport 5900 -desktop Folio \
  -SecurityTypes VncAuth -PasswordFile "$XDG_RUNTIME_DIR/vnc" &
display_pid=$!
# Keep the readiness port closed until the display can actually serve a client.
python3 - <<'PY'
import socket
import time

deadline = time.monotonic() + 15
while time.monotonic() < deadline:
    try:
        with socket.create_connection(("127.0.0.1", 5900), timeout=2) as client:
            if client.makefile("rb").read(4) == b"RFB ":
                break
    except OSError:
        pass
    time.sleep(0.25)
else:
    raise SystemExit("Desktop did not send the RFB greeting")
PY
openbox &
if [ "$mode" = standalone ]; then
  mousepad &
  thunar "$HOME" &
else
  pulseaudio --start --exit-idle-time=-1
  pactl load-module module-null-sink sink_name=meeting
  pactl load-module module-null-sink sink_name=reply
  pactl set-default-sink reply
  pactl set-default-source meeting.monitor
  set -- --web=/usr/share/novnc
fi
websockify "$@" 6080 127.0.0.1:5900 &
proxy_pid=$!
wait -n "$proxy_pid" "$display_pid"
