set -eu
umask 077
: "${FOLIO_DESKTOP_KEY:?A per-pod access key is required}"
mkdir -p -m 700 "$XDG_RUNTIME_DIR"
cat > "$HOME/Meeting notes.txt" <<'EOF'
Folio   /   Meeting notes

This is a private, temporary desktop.
Save your work before ending the meeting.

EOF
export NO_AT_BRIDGE=1
exec dbus-run-session -- sway --unsupported-gpu -c /opt/folio/sway.conf
