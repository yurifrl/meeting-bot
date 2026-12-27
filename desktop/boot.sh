set -eu
mkdir -p -m 700 "$XDG_RUNTIME_DIR"
umask 077
Xvfb "$DISPLAY" -screen 0 1280x720x24 -nolisten tcp &
display_pid=$!
until xdotool getdisplaygeometry 2>/dev/null; do kill -0 "$display_pid"; sleep 0.2; done
openbox &
pulseaudio --start --exit-idle-time=-1
pactl load-module module-null-sink sink_name=meeting
pactl load-module module-null-sink sink_name=reply
pactl set-default-sink reply
pactl set-default-source meeting.monitor
wait "$display_pid"
