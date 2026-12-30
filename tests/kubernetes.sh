#!/bin/bash
# This creates a temporary meeting only on the disposable GitHub Actions cluster.
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "$(kubectl config current-context)" == kind-folio-ci ]]
kubectl create namespace folio
password=$(openssl rand -hex 30)
echo "::add-mask::$password"
kubectl -n folio create secret generic folio-admin --from-literal=ADMIN_PASSWORD="$password" \
  --from-literal=GOOGLE_ACCOUNT_1_EMAIL=listener@example.invalid --from-literal=GOOGLE_ACCOUNT_1_PASSWORD=fixture
images=(-f k8s/values.yaml)
base=$(awk '$1 == "desktopImage:" {print $2}' k8s/values.yaml)
if [[ "${TEST_CANDIDATE:-}" == true ]]; then
  images=(--set "image=ghcr.io/yurifrl/meeting-bot:sha-$GITHUB_SHA-amd64")
  base="ghcr.io/yurifrl/meeting-desktop:sha-$GITHUB_SHA-amd64"
fi
# Keep the application, Freefall parser, Brain and SafetyGate intact. Replace
# just the vendor adapter in a local image that is never published.
[[ "$base" == ghcr.io/yurifrl/meeting-desktop:sha-* ]]
docker build --network=none --build-arg "BASE=$base" -t folio-ci-desktop:fixture -f - tests/meet <<'DOCKER'
ARG BASE
FROM ${BASE}
USER root
RUN --mount=type=bind,source=provider.py,target=/tmp/provider.py \
    /usr/local/lib/freefall/python/bin/python3 -IB -c \
    'from importlib.util import find_spec; from pathlib import Path; Path(find_spec("freefall.providers.openrouter").origin).write_bytes(Path("/tmp/provider.py").read_bytes())'
USER 1000:1000
DOCKER
kind load docker-image folio-ci-desktop:fixture --name folio-ci
helm install folio charts/meeting -n folio "${images[@]}" \
  --set desktopImage=folio-ci-desktop:fixture,freefallProvider=openrouter:folio-ci,meetingAIEnabled=true \
  --set adminOrigin=https://localhost:8443,adminSecret=folio-admin,googleSecret=folio-admin,postgres.enabled=true --wait --timeout 4m
# Route only the disposable Listener's Chromium to the loopback fixture.
kubectl -n folio set env deployment/folio-server CHROME_EXECUTABLE=/tmp/meet/chrome
kubectl -n folio rollout status deployment/folio-server --timeout=90s
kubectl -n folio port-forward svc/folio-server 14782:4781 >"$RUNNER_TEMP/ports.log" 2>&1 &
# Terminate HTTPS locally in CI with the same Host and Upgrade headers as ingress.
cd "$RUNNER_TEMP"
openssl req -x509 -newkey rsa:2048 -nodes -subj /CN=localhost -addext subjectAltName=DNS:localhost \
  -keyout key.pem -out cert.pem -days 1 2>/dev/null
pin=$(openssl x509 -in cert.pem -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | openssl base64 -A)
cat > default.conf <<'NGINX'
server {
  listen 8443 ssl;
  ssl_certificate /etc/nginx/cert.pem;
  ssl_certificate_key /etc/nginx/key.pem;
  location / {
    proxy_pass http://127.0.0.1:14782;
    proxy_set_header Host $http_host;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
  }
}
NGINX
docker run -d --name folio-ingress --network host -v "$PWD/default.conf:/etc/nginx/conf.d/default.conf:ro" \
  -v "$PWD/key.pem:/etc/nginx/key.pem:ro" -v "$PWD/cert.pem:/etc/nginx/cert.pem:ro" nginx:alpine
sleep 2
url=https://localhost:8443
[[ "$(curl --cacert cert.pem -sS -o /dev/null -w '%{http_code}' "$url/runtime")" == 401 ]]
open_admin() {
  agent-browser --executable-path "$(command -v google-chrome)" \
    --args "--ignore-certificate-errors-spki-list=$pin${1:+,$1}" open "$url"
  agent-browser fill 'input[type=password]' "$password"
  agent-browser click 'button'
}
open_admin
agent-browser wait '#createDialog[open]'
agent-browser fill 'input[name=title]' 'CI desktop'
agent-browser click '#startCall'
agent-browser wait '#desktopPanel:not([hidden])'
# Capture startup errors before Folio reaps a failed pod.
for attempt in {1..20}; do
  pod=$(kubectl -n folio-desktops get pods -l app=folio-desktop -o name)
  if [[ -n "$pod" ]]; then break; fi
  sleep 1
done
kubectl -n folio-desktops logs -f "$pod" --all-containers --pod-running-timeout=75s > "$RUNNER_TEMP/desktop.log" 2>&1 &
agent-browser wait '#desktop[src]' --timeout 90000
agent-browser wait --fn '(() => {
  const page = document.querySelector("#desktop").contentDocument;
  const canvas = page?.querySelector("canvas[data-live]");
  if (canvas?.width !== 1280 || canvas.height !== 720) return false;
  const pixels = canvas.getContext("2d").getImageData(0, 360, 1280, 1).data;
  return new Uint32Array(pixels.buffer).some((value, _, row) => value !== row[0]);
})()' --timeout 45000
echo "TailRemote decoded a live desktop"
# Exercise the browser input handlers and read back the result from the pod.
agent-browser eval '(async () => {
  const canvas = document.querySelector("#desktop").contentDocument.querySelector("canvas");
  const {left, top, width, height} = canvas.getBoundingClientRect();
  const pointer = {clientX: left + width/2, clientY: top + height/2, pointerId: 1};
  canvas.dispatchEvent(new PointerEvent("pointermove", pointer));
  canvas.focus();
  async function key(code, down, ctrlKey) {
    canvas.dispatchEvent(new KeyboardEvent(down ? "keydown" : "keyup", {code, ctrlKey}));
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  async function press(code, ctrl=false) {
    if (ctrl) await key("ControlLeft", true, true);
    await key(code, true, ctrl);
    await key(code, false, ctrl);
    if (ctrl) await key("ControlLeft", false, false);
  }
  await press("End", true);
  await press("Enter");
  for (const c of "TAILREMOTE") await press("Key" + c);
  await press("KeyS", true);
})()'
sleep 2
kubectl -n folio-desktops exec "$pod" -- grep -q 'tailremote' '/home/ubuntu/Meeting notes.txt'
echo "TailRemote saved text typed through the browser"
agent-browser wait '#freefallToggle[aria-checked="true"]'
agent-browser click '#freefallToggle'
agent-browser wait '#freefallToggle[aria-checked="false"]'
agent-browser reload
agent-browser wait '#freefall:not([hidden]) #freefallToggle[aria-checked="false"]:enabled' --timeout 45000
agent-browser click '#freefallToggle'
agent-browser wait '#freefallToggle[aria-checked="true"]'
agent-browser wait --fn 'document.querySelector("#freefallResult").textContent.includes("API key") && document.querySelector("#freefallRun").disabled'
echo "Unconfigured Freefall explicitly reports a missing key after the switch is restored"
agent-browser eval '(() => {
  const page = document.querySelector("#desktop").contentDocument;
  page.querySelector("#paste").click();
  page.querySelector("#pasteText").value = "Olá, Folio!\n" + "ã".repeat(250) + "\nfreefall off";
  page.querySelector("dialog form").requestSubmit();
})()'
agent-browser wait --fn 'document.querySelector("#desktop").contentDocument.querySelector("output").textContent === "Paste sent to desktop."'
agent-browser eval '(async () => {
  const canvas = document.querySelector("#desktop").contentDocument.querySelector("canvas");
  canvas.focus();
  for (const [code, pressed, ctrlKey] of [
    ["ControlLeft", true, true], ["KeyS", true, true], ["KeyS", false, true], ["ControlLeft", false, false]
  ]) {
    canvas.dispatchEvent(new KeyboardEvent(pressed ? "keydown" : "keyup", {code, ctrlKey}));
    await new Promise(resolve => setTimeout(resolve, 50));
  }
})()'
sleep 1
kubectl -n folio-desktops exec "$pod" -- grep -qF 'Olá, Folio!' '/home/ubuntu/Meeting notes.txt'
kubectl -n folio-desktops exec "$pod" -- grep -q '^freefall off' '/home/ubuntu/Meeting notes.txt'
echo "The admin dialog pasted multiline Unicode as text while Freefall stayed enabled"
for size in 375x812 1440x1040; do
  agent-browser set viewport "${size%x*}" "${size#*x}"
  agent-browser wait --fn '(() => {
    const frame = document.querySelector("#desktop");
    const canvas = frame.contentDocument?.querySelector("canvas[data-live]");
    return canvas && Math.abs(canvas.getBoundingClientRect().width - frame.clientWidth) < 3;
  })()' --timeout 10000
  agent-browser eval 'document.querySelector("#desktop").scrollIntoView({block: "center"})'
  agent-browser wait 500
  agent-browser screenshot "$RUNNER_TEMP/folio-$size.png"
done
echo 'Desktop scaled to phone width and back'
[[ "$(kubectl -n folio-desktops get pods -l app=folio-desktop -o name | wc -l)" == 1 ]]
meeting=${pod#pod/folio-}
[[ "$(curl --cacert cert.pem -sS -o /dev/null -w '%{http_code}' "$url/$meeting/desktop")" == 401 ]]
[[ "$(curl --cacert cert.pem -sS -o /dev/null -w '%{http_code}' -H "Origin: $url" -H "Upgrade: websocket" "$url/$meeting/stream")" == 401 ]]
agent-browser close
# Freefall must be able to drive the desktop without an admin viewer.
kubectl -n folio-desktops exec "$pod" -c gateway -- /opt/folio/start-gateway.sh --test
kubectl -n folio-desktops exec "$pod" -c desktop -- sh -ec '
  test -z "${FREEFALL_API_KEY:-}${FOLIO_DESKTOP_KEY:-}${GOOGLE_ACCOUNT_1_PASSWORD:-}"
  grep -qx "Freefall checked" "$HOME/Meeting notes.txt"
'
echo "A scripted provider drove the real Freefall loop on Sway with admin closed"
kubectl -n folio-desktops wait --for=delete "$pod" --timeout=140s

# Run the Listener, speaker, Whisper and Postgres against simulated external
# pages with no model key and no admin viewer. No GUI should start on join.
listener=(kubectl -n folio exec -i deployment/folio-server -c server --)
mkdir meet
cp "$GITHUB_WORKSPACE"/tests/meet/{call.html,participant.html,chrome,command.wav,voice.wav,followup.wav,server.js} meet/
CGO_ENABLED=0 go build -C "$GITHUB_WORKSPACE/lab/relay" -o "$PWD/meet/relay" .
openssl req -x509 -newkey rsa:2048 -nodes -subj /CN=localhost \
  -keyout meet/key.pem -out meet/cert.pem -days 1 2>/dev/null
openssl x509 -in meet/cert.pem -pubkey -noout | openssl pkey -pubin -outform der | \
  openssl dgst -sha256 -binary | openssl base64 -A > meet/pin
tar -cf - meet | "${listener[@]}" tar -C /tmp -xf -
"${listener[@]}" env FOLIO_RELAY=loopback-only /tmp/meet/relay </dev/null &
"${listener[@]}" bun /tmp/meet/server.js </dev/null &
"${listener[@]}" timeout 10s sh -ec 'until test -s /tmp/meet/phase; do sleep 0.1; done'
curl --cacert cert.pem -fsS -c cookies -H "Origin: $url" --data-urlencode "password=$password" "$url/login"
api() {
  curl --cacert cert.pem -fsS -b cookies -H "Origin: $url" -H 'X-Studio: 1' "$@"
}
# Install the exact ZIP offered to signed-in admins. Use a separate Chromium
# session inside Kind with the same loopback-only routing as the Listener.
pair='{"op":"pair"}'
[[ "$(curl --cacert cert.pem -sS -o /dev/null -w '%{http_code}' -H "Origin: $url" -H 'X-Studio: 1' --json "$pair" "$url/invitation-devices")" == 401 ]]
api "$url/folio-extension.zip" | "${listener[@]}" sh -ec '
  cat > /tmp/meet/extension.zip
  python -m zipfile -e /tmp/meet/extension.zip /tmp/meet/extension
'
participant() {
  "${listener[@]}" env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/home/bun AGENT_BROWSER_NO_VERSION_CHECK=1 \
    agent-browser --session ci-participant "$@"
}
invite_in_chrome() {
  participant --executable-path /tmp/meet/chrome --extension /tmp/meet/extension \
    --args '--headless=new,--no-sandbox,--disable-dev-shm-usage' open https://folio.syscd.space/login
  participant wait 'input[type=password]'
  # Keep the disposable password off the kubectl command line and out of logs.
  printf '[["fill","input[type=password]","%s"],["click","button"]]' "$password" | \
    participant batch --bail --json --omit-command >/dev/null 2>&1
  participant wait --url 'https://folio.syscd.space/'
  participant open https://folio.syscd.space/invitations
  participant wait '#pairBrowser:enabled'
  participant click '#pairBrowser'
  participant wait --fn 'document.querySelector("output").textContent.startsWith("Paired")'
  participant open "https://meet.google.com/$1?participant=1"
  participant fill 'textarea[data-panel-focus-target]' '@folio join meeting'
  participant press Enter
  participant wait --fn 'document.querySelector("[role=status]")?.textContent.startsWith("Invitation sent")'
  participant close
  echo "The packaged Chrome extension paired and invited Folio from a trusted Enter in Meet chat."
}
invite_in_chrome aaa-bbbb-ccc

# A different paired browser cannot replay the same event, even after leave.
device=$(api --json "$pair" "$url/invitation-devices" | jq -er .token)
echo "::add-mask::$device"
invite() {
  local data
  data=$(jq -nc '{code:"aaa-bbbb-ccc",event:"initial",body:"@folio join meeting",sent:(now*1000|floor)}')
  curl --cacert cert.pem -sS -H 'Origin: chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' \
    -H "Authorization: Bearer $device" --json "$data" "$url/meet-invite" | jq -er .state
}
[[ "$(invite)" == duplicate ]]
meeting=$(api "$url/meetings" | jq -er 'select(length == 2) | .[0].id')
pod="pod/folio-$meeting"
phase() {
  printf '%s' "$1" | "${listener[@]}" sh -c 'cat > /tmp/meet/phase'
}
wait_for_marker() {
  "${listener[@]}" timeout 30s sh -ec 'until test -s "/tmp/meet/$1"; do sleep 0.2; done' sh "$1"
}
wait_for_call() {
  for attempt in {1..100}; do
    call=$(api "$url/$meeting")
    if jq -e '.connection | .errors != {} or .presentation.error or .freefall.state == "error"' <<<"$call" >/dev/null; then break; fi
    if jq -e "$1" <<<"$call" >/dev/null; then return; fi
    if jq -e '.connection.active == false' <<<"$call" >/dev/null; then break; fi
    sleep 1
  done
  jq '{connection,desktop,segments,chat}' <<<"$call"
  return 1
}
check_chat_ui() {
  local expected
  expected=$(jq -c '.chat | map([.event,.speaker,.body,.bot])' <<<"$call")
  agent-browser wait '#chatPanel:not([hidden])'
  agent-browser wait --fn "(() => {
    const rows = Array.from(document.querySelectorAll('#chat > div'), row => [
      row.dataset.event, row.querySelector('bdi').innerText, row.querySelector('p').innerText,
      row.hasAttribute('data-bot') && row.querySelector('small')?.innerText === 'Bot'
    ]);
    return JSON.stringify(rows) === JSON.stringify($expected);
  })()" --timeout 15000
}
check_audio() {
  wait_for_call ".connection.admitted and (.segments | length >= $1)"
  jq '.segments[-1]' <<<"$call"
  jq -e --argjson count "$1" '(.segments | length == $count) and .desktop == "stopped"
    and .connection.freefall.state == "ready" and .connection.freefall.owner == "meeting"
    and (.segments[-1] | .speaker == "Google Meet" and .lang == "en" and (.body | test("open.*browser"; "i")))' <<<"$call"
  no_desktop
}
no_desktop() {
  kubectl -n folio-desktops get pods -l app=folio-desktop -o json | jq -e '.items | length == 0'
}
check_audio 1
echo "Whisper saved private speaker playback without captions or a desktop"
phase rtc
check_audio 2
echo "Whisper separately saved the incoming WebRTC track without starting the graphical session"

phase invite
wait_for_call '(.chat | length) >= 5'
jq -e '(.chat | map([.event,.speaker,.body,.bot])) == [
  ["initial","Inviting participant","@folio join meeting",false],
  ["outgoing-1","Folio","Folio · I’ve joined. I’m listening and transcribing.",true],
  ["greeting","João","Olá, Ana!",false],
  ["invite","Ana","@Folio join meeting",false],
  ["outgoing-2","Folio","Folio · I’ve joined. I’m listening and transcribing.",true]
] and .desktop == "stopped"' <<<"$call"
[[ "$(curl --cacert cert.pem -sS -o /dev/null -w '%{http_code}' "$url/$meeting")" == 401 ]]
open_admin
agent-browser set viewport 1440 1040
check_chat_ui
agent-browser wait '#startDesktop:not([hidden]):enabled'
agent-browser wait '#shareScreen:enabled'
agent-browser wait --fn 'document.querySelector("#desktop").hidden && !document.querySelector("#desktop").hasAttribute("src")'
agent-browser screenshot "$RUNNER_TEMP/folio-demand-1440x1040.png"
agent-browser close
# Missing credentials must never start the desktop or run a shortcut.
phase request
wait_for_call '.connection.freefall.state == "unconfigured" and .desktop == "stopped"'
wait_for_marker unconfigured-1
no_desktop
phase caption
wait_for_call '(.segments | length == 3) and .connection.freefall.state == "unconfigured" and .desktop == "stopped"'
jq -e '(.segments[-1] | .speaker == "Test speaker" and .lang == null and .body == "Hey, Folio, open a browser.")' <<<"$call"
wait_for_marker unconfigured-2
no_desktop
echo "Addressed chat and speech with no key left the desktop off"
tool() {
  local listener_id
  listener_id=$(api "$url/$meeting" | jq -er .connection.listener)
  api -H "X-Folio-Listener: $listener_id" --json "$(jq -nc --arg name "$1" '{name:$name}')" "$url/$meeting/tool" | jq -e '. == true'
}
tool share_screen
wait_for_call '.desktop == "ready" and .connection.presentation.state == "sharing"'
echo "The share_screen tool started the graphical desktop and delivered nonblank video"
kubectl -n folio-desktops exec "$pod" -c gateway -- sh -ec \
  'swaymsg -s "$XDG_RUNTIME_DIR"/sway-ipc.*.sock -r -t get_tree' | \
  jq -e '[.. | objects | select(.app_id? == "netsurf-gtk")] | length == 0'
echo "No browser action without a model"
# Trim "Hey Folio" in the pause before "please" and
# pad the recording so Chrome can start capture and won't loop the phrase.
python3 - <<'PY'
import wave
with wave.open("meet/voice.wav", "rb") as clip, wave.open("admin.wav", "wb") as mic:
    assert (clip.getframerate(), clip.getsampwidth(), clip.getnchannels()) == (16000, 2, 1)
    mic.setparams(clip.getparams())
    clip.setpos(14000)
    mic.writeframes(bytes(24000) + clip.readframes(clip.getnframes()) + bytes(20 * 32000))
PY
admin_mic="--use-fake-device-for-media-stream,--use-fake-ui-for-media-stream,--use-file-for-fake-audio-capture=$RUNNER_TEMP/admin.wav"
open_admin "$admin_mic"
agent-browser set viewport 1440 1040
agent-browser wait --fn 'document.querySelector("#desktop")?.contentDocument?.querySelector("canvas[data-live]") && /browser/i.test(document.querySelector("#feed").innerText)' --timeout 45000
agent-browser screenshot "$RUNNER_TEMP/folio-speech-1440x1040.png"

# Use the native app through TailRemote while the desktop has no model key.
# Only the synthetic test session may copy its result for an exact readback.
desktop_command() {
  kubectl -n folio-desktops exec "$pod" -c desktop -- sh -ec '
    for ipc in "$XDG_RUNTIME_DIR"/sway-ipc.*.sock; do export SWAYSOCK="$ipc"; done
    for display in "$XDG_RUNTIME_DIR"/wayland-*; do
      [ -S "$display" ] || continue
      export WAYLAND_DISPLAY="${display##*/}"
      exec "$@"
    done
    exit 1' sh "$@"
}
wait_debugger() {
  local title expected="${1:+Speech Debugger · $1}"
  for attempt in {1..60}; do
    title=$(desktop_command swaymsg -r -t get_tree |
      jq -r '.. | objects | .name? // empty | select(startswith("Speech Debugger · "))')
    [[ "$title" == "$expected" ]] && return
    sleep 0.5
  done
  echo "Expected '$expected', saw '$title'" >&2
  desktop_command grim - > "$RUNNER_TEMP/folio-debugger-failure-1280x720.png"
  return 1
}
click_viewer() {
  agent-browser frame '#desktop'
  agent-browser click "$1"
  agent-browser frame main
}
before_debug=$(api "$url/$meeting")
agent-browser eval '(() => {
  document.querySelector("#desktop").scrollIntoView({block: "center"});
  const viewer = document.querySelector("#desktop").contentWindow;
  const canvas = viewer.document.querySelector("canvas");
  window.ctrl = async (...keys) => {
    canvas.focus();
    keys.unshift("ControlLeft");
    const held = new Set();
    for (const code of keys.concat([...keys].reverse())) {
      const down = !held.delete(code);
      if (down) held.add(code);
      canvas.dispatchEvent(new KeyboardEvent(down ? "keydown" : "keyup", {
        code, ctrlKey: held.has("ControlLeft"), shiftKey: held.has("ShiftLeft")
      }));
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  };
  const send = viewer.WebSocket.prototype.send;
  window.micBytes = 0;
  viewer.WebSocket.prototype.send = function(data) {
    if (data.byteLength && new Uint8Array(data)[0] === 2) micBytes += data.byteLength - 1;
    return send.call(this, data);
  };
})()'
click_viewer '#debugger'
wait_debugger Idle
agent-browser eval '(async () => { await ctrl("Digit2"); await ctrl("KeyR"); })()'
wait_debugger Recording
click_viewer '#mic'
agent-browser wait --fn 'micBytes >= 4 * 32000' --timeout 15000
click_viewer '#mic'
agent-browser wait --fn 'document.querySelector("#desktop").contentDocument.querySelector("#mic").getAttribute("aria-pressed") === "false"'
agent-browser eval 'ctrl("KeyS")'
wait_debugger Ready
agent-browser eval 'ctrl("KeyP")'
agent-browser wait --fn 'document.querySelector("#desktop").contentDocument.querySelector("#playback").currentTime > 0.25'
wait_debugger Ready
agent-browser eval 'ctrl("KeyT")'
wait_debugger 'Transcript (en)'
agent-browser eval 'ctrl("ShiftLeft", "KeyC")'
desktop_command timeout 5s wl-paste | grep -Eiq '^please write blue ocean and save[.!?]?$'
desktop_command grim - > "$RUNNER_TEMP/folio-debugger-1280x720.png"
for size in 375x812 1440x1040; do
  agent-browser set viewport "${size%x*}" "${size#*x}"
  agent-browser eval 'document.querySelector("#desktop").scrollIntoView({block: "center"})'
  agent-browser wait --fn '!!document.querySelector("#desktop").contentDocument.querySelector("canvas[data-live]")'
  agent-browser screenshot "$RUNNER_TEMP/folio-debugger-$size.png"
done
agent-browser eval 'ctrl("KeyL")'
wait_debugger Idle
agent-browser eval 'ctrl("KeyQ")'
wait_debugger ""
api "$url/$meeting" | jq -e --argjson saved "$before_debug" '
  .segments == $saved.segments and .chat == $saved.chat and .connection.presentation.state == "sharing"'
kubectl -n folio-desktops exec "$pod" -c gateway -- test ! -e /tmp/folio-provider.jsonl
echo "The native debugger recorded and played viewer audio and transcribed it offline without a meeting action."
agent-browser close
tool stop_sharing
wait_for_call '.connection.presentation.state == "idle" and .desktop == "ready"'
# Require proof inside the page that the video ended and the browser API was restored.
phase confirm
"${listener[@]}" timeout 15s sh -ec 'until test -f /tmp/meet/stopped; do sleep 0.25; done'
tool leave
wait_for_call '.connection | .active == false and .state == "Disconnected" and .freefall.owner == "none" and .leaveReason == "Left Meet on request"'
kubectl -n folio-desktops wait --for=delete "$pod" --timeout=60s
echo "The Listener stopped the video, left and removed the meeting pod"
[[ "$(invite)" == duplicate ]]
api --json '{"op":"revoke"}' "$url/invitation-devices" | jq -e '.state == "revoked"'
[[ "$(invite)" == pair ]]
api "$url/meetings" | jq -e 'length == 2'
echo "The invitation started exactly one Listener. Replays after leaving and revoked pairings were rejected."

# Only the Kind image recognizes this sentinel. The Deployment picks up the
# optional key on restart. The next on-demand desktop receives it on creation.
kubectl -n folio-desktops create secret generic folio-freefall --from-literal=OPENROUTER_API_KEY=fixture-only
kubectl -n folio-desktops rollout restart deployment/folio-meeting-ai
kubectl -n folio-desktops rollout status deployment/folio-meeting-ai --timeout=90s
phase lobby
invite_in_chrome ddd-eeee-fff
meeting=$(api "$url/meetings" | jq -er 'select(length == 3) | .[0].id')
pod="pod/folio-$meeting"
wait_for_call '.connection.state == "Waiting for admission"'
jq -e '(.connection.admitted == false) and (.segments|length == 0) and .desktop == "stopped"
  and (.chat|map([.body,.bot])) == [["@folio join meeting",false]]' <<<"$call"
phase listen
check_audio 1
wait_for_call '(.chat|length) == 2 and .chat[1].bot'
echo "Folio saved the invitation before admission and only replied after admission."

meeting_trace() {
  kubectl -n folio-desktops exec deployment/folio-meeting-ai -- cat /tmp/folio-provider.jsonl |
    jq -se 'map(.event) == ["share_and_task"]'
}
desktop_trace() {
  kubectl -n folio-desktops exec "$pod" -c gateway -- cat /tmp/folio-provider.jsonl
}
check_saved_edits() {
  local saved
  saved=$(kubectl -n folio-desktops exec "$pod" -c desktop -- sh -ec \
    'grep -E "Handoff complete|Blue Ocean|Green Mountain" "$HOME/Meeting notes.txt"')
  [[ "$saved" == "$(printf '%s\n' "$@")" ]]
}

# The desktop must confirm the presentation grant after proving vision works.
# No admin is present for either decision or the subsequent action.
phase handoff
wait_for_call '.desktop == "ready" and .connection.freefall.owner == "desktop" and .connection.presentation.state == "sharing"'
for notice in starting sharing done; do
  wait_for_marker "notice-$notice"
done
meeting_trace
presented=$("${listener[@]}" cat /tmp/meet/presented)
desktop_trace | jq -se --argjson live "$presented" '
  map(.event) == ["vision_ready","share_and_task","plan","verify"] and .[1].at <= $live and .[2].at >= $live'
check_saved_edits "Handoff complete"
echo "The meeting AI requested sharing once. Meet received video before Freefall edited and saved the note."

# Play both voice recordings with the admin browser closed and no caption region.
# Wait for each saved echo, since /notice is written before the next chat poll.
wait_for_call '(.chat | length) >= 7'
jq -e '(.chat | map([.speaker,.body,.bot])) == [
  ["Inviting participant","@folio join meeting",false],
  ["Folio","Folio · I’ve joined. I’m listening and transcribing.",true],
  ["Ana","@Folio: Share your screen and add Handoff complete to the open document, then save it.",false],
  ["Folio","Folio · Starting the desktop. I’ll let you know when it’s ready.",true],
  ["Folio","Folio · The desktop is ready.",true],
  ["Folio","Folio · I’m sharing the desktop.",true],
  ["Folio","Folio · I finished the desktop task.",true]
]' <<<"$call"
check_voice_edit() {
  local previous="$call" segments replies
  segments=$(jq '.segments | length' <<<"$previous")
  replies=$(jq '.chat | length' <<<"$previous")
  phase "$1"
  wait_for_call "(.segments | length) > $segments and (.chat | length) > $replies"
  # Whisper can return several segments for one utterance. Require exactly
  # the new command, one new completion, and all prior history intact.
  jq -e --argjson previous "$previous" --arg phrase "$2" '
    ($previous.segments | length) as $start |
    .connection.freefall.owner == "desktop" and .connection.presentation.state == "sharing"
    and (.connection.freefall.audio | .source == "desktop" and .batches > ($previous.connection.freefall.audio.batches // 0))
    and .segments[:$start] == $previous.segments
    and (.segments | all(.speaker == "Google Meet" and .lang == "en" and (.event | fromjson | .[0] == "Google Meet")))
    and (.segments[$start:] | map(.body) | join(" ") |
      test("^hey,? f[oó]lio[,:.!?]? please write " + $phrase + " and save[.!?]?$"; "i"))
    and .chat[:-1] == $previous.chat
    and (.chat | .[-1].bot and .[-1].speaker == "Folio" and .[-1].body == .[-2].body
      and (map(.event) | length == (unique | length)))' <<<"$call"
}
check_voice_edit voice "Blue Ocean"
desktop_trace | jq -se 'map(.event) == ["vision_ready","share_and_task","plan","verify","desktop_task","voice_plan","verify"]'
check_saved_edits "Handoff complete" "Blue Ocean"
check_voice_edit followup "Green Mountain"
jq -e '.connection.freefall.audio | .source == "desktop" and (.batches | type == "number" and . >= 2)' <<<"$call"
desktop_trace | jq -se 'map(.event) == ["vision_ready","share_and_task","plan","verify","desktop_task","voice_plan","verify","desktop_task","followup_plan","verify"]'
check_saved_edits "Handoff complete" "Blue Ocean" "Green Mountain"
echo "The desktop received both WebRTC commands and Freefall saved each change once."

phase evidence
wait_for_marker captured
"${listener[@]}" cat /tmp/meet/frame.png > "$RUNNER_TEMP/folio-meet-video-1280x720.png"
open_admin "$admin_mic"
agent-browser set viewport 1440 1040
agent-browser wait --fn 'document.querySelector("#desktop")?.contentDocument?.querySelector("canvas[data-live]") && !document.querySelector("#stopSharing").hidden' --timeout 45000
agent-browser wait --fn 'document.querySelector("#meetToolStatus").textContent.includes("Speech decoded on desktop")' --timeout 15000
check_chat_ui
agent-browser screenshot "$RUNNER_TEMP/folio-handoff-1440x1040.png"

# Observe the real tracks, upload and response from this synthetic browser.
# Resource Timing can omit entries or status codes and has no response body.
agent-browser wait '#voicePanel:not([hidden]) #voiceButton:enabled'
agent-browser eval '(() => {
  const devices = navigator.mediaDevices;
  const capture = devices.getUserMedia.bind(devices);
  window.micTracks = [];
  devices.getUserMedia = async options => {
    const stream = await capture(options);
    micTracks.push(...stream.getAudioTracks());
    return stream;
  };
  const send = window.fetch.bind(window);
  window.voiceUploads = [];
  window.fetch = (url, options) => {
    const result = send(url, options);
    if (!String(url).endsWith("/voice")) return result;
    const wav = options.body;
    const upload = { method: options.method, type: wav.type, bytes: wav.size };
    voiceUploads.push(upload);
    wav.arrayBuffer().then(buffer => {
      let peak = 0;
      for (const n of new Int16Array(buffer, 44)) peak = Math.max(peak, Math.abs(n));
      upload.peak = peak;
    });
    result.then(async response => {
      upload.status = response.status;
      const body = await response.clone().text();
      if (response.status === 202) upload.text = JSON.parse(body).text;
      else upload.error = body.slice(0, 160);
    }, error => { upload.error = error.name; });
    return result;
  };
})()'
voice_diagnostics() {
  agent-browser eval '({
    message: document.querySelector("#voiceStatus")?.textContent,
    elapsed: document.querySelector("#voiceTime")?.textContent,
    button: document.querySelector("#voiceButton span")?.textContent,
    tracks: window.micTracks?.map(t => ({ state: t.readyState, muted: t.muted, rate: t.getSettings().sampleRate })),
    uploads: window.voiceUploads
  })' || true
  agent-browser screenshot "$RUNNER_TEMP/folio-voice-failure-1440x1040.png" || true
}
trap voice_diagnostics ERR
record_admin() {
  agent-browser click '#voiceButton'
  agent-browser wait --fn "micTracks.length === $1 && micTracks.at(-1).readyState === 'live' &&
    !document.querySelector('#voiceCancel').hidden &&
    document.querySelector('#voiceButton:enabled')?.textContent.trim() === 'Send voice'"
}
record_admin 1
# The clip ends at 2.75 s. Wait for four seconds of actual worklet samples,
# since Chrome on a loaded runner can lag behind the wall clock.
agent-browser wait --fn 'parseInt(document.querySelector("#voiceTime").textContent, 10) >= 4'
agent-browser click '#voiceButton'
agent-browser wait --fn 'document.querySelector("#voiceButton:enabled span")?.textContent === "Talk to Folio"' --timeout 60000
agent-browser wait --fn 'micTracks[0].readyState === "ended" &&
  voiceUploads.length === 1 && voiceUploads[0].method === "POST" &&
  voiceUploads[0].type === "audio/wav" && voiceUploads[0].peak > 32 &&
  voiceUploads[0].status === 202 && /^please write blue ocean and save[.!?]?$/i.test(voiceUploads[0].text) &&
  document.querySelector("#voiceStatus").textContent === "Folio heard “" + voiceUploads[0].text + "”"' --timeout 3000
before_admin="$call"
wait_for_call '(.chat | length) >= 10'
jq -e --argjson saved "$before_admin" '.segments == $saved.segments and .connection.freefall.owner == "desktop"
  and .connection.freefall.audio == $saved.connection.freefall.audio
  and (.chat | length == 10 and .[-1].bot and .[-1].body == .[-2].body and .[-1].event != .[-2].event)' <<<"$call"
check_saved_edits "Handoff complete" "Blue Ocean" "Green Mountain" "Blue Ocean"
agent-browser screenshot "$RUNNER_TEMP/folio-admin-voice-1440x1040.png"
record_admin 2
agent-browser click '#voiceCancel'
agent-browser wait --fn 'micTracks[1].readyState === "ended" && document.querySelector("#voiceCancel").hidden &&
  document.querySelector("#voiceButton:enabled")?.textContent.trim() === "Talk to Folio" && voiceUploads.length === 1'
desktop_trace | jq -se 'map(.event) == ["vision_ready","share_and_task","plan","verify","desktop_task","voice_plan","verify","desktop_task","followup_plan","verify","desktop_task","voice_plan","verify"]'
trap - ERR
echo "Admin speech without a wake word saved one edit and stayed out of the Meet transcript. Cancelling the next capture released the mic without uploading."
agent-browser close

phase stop
wait_for_call '.connection.presentation.state == "idle" and .connection.freefall.owner == "desktop" and .desktop == "ready"'
wait_for_marker notice-stopped
wait_for_marker ended
# Attach to the gateway before the final command. The desktop is ephemeral
# and may have disappeared by the time Folio confirms its departure.
kubectl -n folio-desktops exec "$pod" -c gateway -- timeout 30s sh -ec '
  echo watching
  until grep -q leave /tmp/folio-provider.jsonl; do sleep 0.05; done
  cat /tmp/folio-provider.jsonl
' | {
  read -r marker
  [[ "$marker" == watching ]]
  phase leave
  jq -se 'map(.event) == ["vision_ready","share_and_task","plan","verify","desktop_task","voice_plan","verify","desktop_task","followup_plan","verify","desktop_task","voice_plan","verify","stop_sharing","leave"]'
}
wait_for_call '.connection | .active == false and .state == "Disconnected" and .freefall.owner == "none" and .leaveReason == "Left Meet on request"'
kubectl -n folio-desktops wait --for=delete "$pod" --timeout=60s
meeting_trace
no_desktop
echo "Freefall handled the follow-up chat. Video ended, Folio left and the desktop was deleted."

# Exercise a fresh manual join, independently of the extension. Only
# meet.google.com is routed to the call fixture, so following tel.meet fails.
phase listen
open_admin
agent-browser set viewport 1440 1040
agent-browser wait '#new'
agent-browser click '#new'
agent-browser fill 'input[name=title]' 'CI dial-in link'
agent-browser fill 'input[name=link]' 'https://tel.meet/aaa-bbbb-ccc?pin=123456'
agent-browser click '#startCall'
agent-browser wait --fn 'document.querySelector("h1")?.textContent === "CI dial-in link"'
meeting=$(api "$url/meetings" | jq -er 'select(length == 4) | .[0] | select(.title == "CI dial-in link") | .id')
check_audio 1
agent-browser wait --fn '/open.*browser/i.test(document.querySelector("#feed")?.innerText)'
agent-browser screenshot "$RUNNER_TEMP/folio-dial-in-1440x1040.png"
api --json '{"title":"Same room","link":"https://meet.google.com/aaa-bbbb-ccc"}' "$url/meetings" |
  jq -e --arg id "$meeting" '. == $id'
echo "A tel.meet link in New meeting reached the call and saved speech. The canonical link reused the same Listener."

# Move an active presentation. The same desktop and history must survive
# while the next room is in the lobby, with presentation off by default.
pod="pod/folio-$meeting"
tool share_screen
wait_for_call '.desktop == "ready" and .connection.presentation.state == "sharing"'
uid=$(kubectl -n folio-desktops get "$pod" -o jsonpath='{.metadata.uid}')
previous_listener=$(jq -er .connection.listener <<<"$call")
agent-browser wait --fn 'document.querySelector("#desktop")?.contentDocument?.querySelector("canvas[data-live]")' --timeout 45000
agent-browser eval 'window.originalDesktop = document.querySelector("#desktop").contentDocument; true'
phase redraw
wait_for_marker redraw
# Drop both TailRemote encoders, without stopping the gateway, compositor or
# Meet. Require a new first frame in the original iframe and a live share.
agent-browser eval '(() => {
  const canvas = originalDesktop.querySelector("canvas");
  window.lostVideo = false;
  const observer = new MutationObserver(() => {
    if (!canvas.dataset.live) {
      window.lostVideo = true;
      observer.disconnect();
    }
  });
  observer.observe(canvas, {attributes: true, attributeFilter: ["data-live"]});
})()'
kubectl -n folio-desktops exec "$pod" -c gateway -- bun -e '
  const fs = require("node:fs");
  function encoders() {
    return fs.readdirSync("/proc").filter(pid => {
      if (!/^\d+$/.test(pid)) return false;
      try {
        const [name, flag] = fs.readFileSync("/proc/"+pid+"/cmdline","utf8").split("\0");
        return name.split("/").pop()==="tailremote" && flag==="--folio-stream";
      } catch { return false; }
    });
  }
  const prior = encoders();
  if (prior.length !== 2) throw Error("Expected both admin and Meet video streams");
  for (const pid of prior) process.kill(Number(pid),"SIGTERM");
  for (let i = 0; i < 50; i++) {
    await Bun.sleep(200);
    const current = encoders();
    if (current.length === 2 && current.every(pid => !prior.includes(pid))) process.exit(0);
  }
  throw Error("TailRemote did not restore both streams");'
agent-browser wait --fn 'window.lostVideo && originalDesktop === document.querySelector("#desktop").contentDocument && originalDesktop.querySelector("canvas[data-live]") && originalDesktop.querySelector("#mic").textContent === "Mic off"' --timeout 20000
click_viewer '#debugger'
phase recovery
wait_for_marker recovered
agent-browser screenshot "$RUNNER_TEMP/folio-reconnected-1440x1040.png"
api "$url/$meeting" | jq -e --arg listener "$previous_listener" '.connection | .admitted and .listener == $listener and .presentation.state == "sharing"'
echo "Both TailRemote streams recovered on the same active Meet call"
agent-browser click '#changeMeeting'
agent-browser fill '#changeMeetingLink' 'https://tel.meet/not-a-room'
agent-browser click '#saveMeeting'
agent-browser wait --fn 'document.querySelector("#changeMeetingStatus").textContent.includes("meeting code")'
api "$url/$meeting" | jq -e '.connection.admitted and .connection.presentation.state == "sharing"'
phase lobby
agent-browser fill '#changeMeetingLink' 'https://tel.meet/ddd-eeee-fff'
agent-browser screenshot "$RUNNER_TEMP/folio-change-1440x1040.png"
agent-browser click '#saveMeeting'
agent-browser wait --fn '!document.querySelector("#changeMeetingDialog").open && document.querySelector("#meta").textContent.includes("ddd-eeee-fff")' --timeout 60000
wait_for_call '.connection.state == "Waiting for admission"'
jq -e '.meetLink == "https://meet.google.com/ddd-eeee-fff" and .desktop == "ready" and
  (.connection.admitted == false) and (.segments|length == 1)' <<<"$call"
agent-browser wait --fn 'document.querySelector("#runtime").textContent.includes("organizer to admit")'
agent-browser screenshot "$RUNNER_TEMP/folio-waiting-1440x1040.png"
phase listen
wait_for_call '.connection.admitted and .connection.presentation.state == "idle" and
  (.segments|length >= 2) and .desktop == "ready"'
[[ "$(kubectl -n folio-desktops get "$pod" -o jsonpath='{.metadata.uid}')" == "$uid" ]]
agent-browser wait --fn 'window.originalDesktop === document.querySelector("#desktop").contentDocument && document.querySelectorAll("#feed p").length >= 2'
agent-browser screenshot "$RUNNER_TEMP/folio-moved-1440x1040.png"
stale='{"previous":"https://meet.google.com/aaa-bbbb-ccc","link":"https://meet.google.com/ggg-hhhh-iii"}'
expect_conflict() {
  [[ "$(curl --cacert cert.pem -sS -b cookies -H "Origin: $url" -H 'X-Studio: 1' -o /dev/null -w '%{http_code}' "$@")" == 409 ]]
}
expect_conflict --json "$stale" "$url/$meeting/change-meeting"
expect_conflict -H "X-Folio-Listener: $previous_listener" --json '{"name":"leave"}' "$url/$meeting/tool"
tool leave
wait_for_call '.connection.active == false'
agent-browser wait '#connect:not([hidden])'
agent-browser click '#changeMeeting'
agent-browser fill '#changeMeetingLink' 'https://meet.google.com/aaa-bbbb-ccc'
agent-browser click '#saveMeeting'
agent-browser wait --fn '!document.querySelector("#changeMeetingDialog").open && document.querySelector("#meta").textContent.includes("aaa-bbbb-ccc")'
api "$url/$meeting" | jq -e '.connection.active == false and (.segments|length >= 2)'
agent-browser close
echo "An active move kept the desktop and transcript private. Editing a stopped meeting did not rejoin."
