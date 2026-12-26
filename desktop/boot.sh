set -eu
mkdir -p -m 700 "$XDG_RUNTIME_DIR"
umask 077
if [ -n "${FOLIO_VNC_PASSWORD:-}" ]; then
  printf '%s\n' "$FOLIO_VNC_PASSWORD" > "$XDG_RUNTIME_DIR/pass"
  unset FOLIO_VNC_PASSWORD
  mode=standalone
else
  python3 -c 'import secrets; print(secrets.token_hex(4))' > "$XDG_RUNTIME_DIR/pass"
  mode=lab
fi
Xvfb :99 -screen 0 1280x720x24 -nolisten tcp &
sleep 1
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
# Only websockify connects to X11's VNC server. The isolated desktop has no DNS.
x11vnc -display :99 -localhost -no6 -nolookup -forever -shared \
  -passwdfile "$XDG_RUNTIME_DIR/pass" -rfbport 5900 -noxdamage -nosel &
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
exec websockify "$@" 6080 127.0.0.1:5900
