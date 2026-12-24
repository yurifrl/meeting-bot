set -eu
mkdir -p -m 700 "$XDG_RUNTIME_DIR"
Xvfb :99 -screen 0 1280x720x24 -nolisten tcp &
sleep 1
openbox &
pulseaudio --start --exit-idle-time=-1
pactl load-module module-null-sink sink_name=meeting
pactl load-module module-null-sink sink_name=reply
pactl set-default-sink reply
pactl set-default-source meeting.monitor
umask 077
python3 -c 'import secrets; print(secrets.token_hex(4))' > "$XDG_RUNTIME_DIR/pass"
x11vnc -display :99 -localhost -forever -shared -passwdfile "$XDG_RUNTIME_DIR/pass" -rfbport 5900 -noxdamage -nosel &
exec websockify --web=/usr/share/novnc 6080 127.0.0.1:5900
