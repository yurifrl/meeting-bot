set -eu
umask 077
if [ "${1:-}" = "--desktop-only" ]; then
  unset FOLIO_DESKTOP_KEY FOLIO_FREEFALL_OFF FREEFALL_PROVIDER FREEFALL_API_KEY
else
  : "${FOLIO_DESKTOP_KEY:?A per-pod access key is required}"
fi
mkdir -p -m 700 "$XDG_RUNTIME_DIR"
chmod 00700 "$XDG_RUNTIME_DIR"
if [ "${1:-}" = "--desktop-only" ]; then
  while [ ! -f "$XDG_RUNTIME_DIR/activate" ]; do sleep 0.2; done
fi
# The application launcher opens its cache directory on the first search.
mkdir -p -m 700 "$HOME/.cache"
cat > "$HOME/Meeting notes.txt" <<'EOF'
Folio   /   Meeting notes

This is a private, temporary desktop.
Save your work before ending the meeting.

Super + Space   Find an app
Ctrl + Alt + D  Speech Debugger
Alt + Tab       Switch apps
Super + F       Toggle full screen
Super + Q       Close the current window

EOF
export NO_AT_BRIDGE=1
exec dbus-run-session -- sway --unsupported-gpu -c /opt/folio/sway.conf
