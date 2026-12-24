#!/bin/bash
# Explicitly target a dedicated, disposable local meeting for this test.
set -eu
id=${1:?Pass a disposable local meeting UUID}
[[ "$id" =~ ^[0-9a-f-]{36}$ ]] || exit 1
browser() { agent-browser --session folio-e2e "$@"; }
trap 'browser close >/dev/null' EXIT
browser --executable-path "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" open "http://127.0.0.1:4781/#$id"
browser set viewport 1440 960
browser wait '#room'
browser frame '#room'
browser wait --fn 'document.querySelector("video").videoWidth>0'
browser fill '#chat' /ping
browser click 'form button'
browser wait --fn 'document.querySelector("pre").textContent.includes("pong")'
browser click '#take'
browser wait --fn 'document.querySelector("#take").textContent==="Release control"'
browser click '#step'
browser wait --fn 'document.querySelector("pre").textContent.includes("verified")'
browser frame main
browser wait --fn 'document.querySelector("#board button")!==null'
browser screenshot "$PWD/.local/meeting-check.png"
