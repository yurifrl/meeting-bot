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
if [[ "${TEST_CANDIDATE:-}" == true ]]; then
  images=(--set "image=ghcr.io/yurifrl/meeting-bot:sha-$GITHUB_SHA-amd64" \
    --set "desktopImage=ghcr.io/yurifrl/meeting-desktop:sha-$GITHUB_SHA-amd64")
fi
helm install folio charts/meeting -n folio "${images[@]}" \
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
  agent-browser --executable-path "$(command -v google-chrome)" --args "--ignore-certificate-errors-spki-list=$pin" open "$url"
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

# Run the unmodified server, browser, speaker, Whisper, Postgres and desktop
# together. Only the external pages are simulated. No admin viewer is open.
listener=(kubectl -n folio exec -i deployment/folio-server -c server --)
mkdir meet
cp -R "$GITHUB_WORKSPACE"/tests/meet/. meet/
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
meeting=$(api --json '{"title":"CI speech","link":"https://meet.google.com/aaa-bbbb-ccc"}' "$url/meetings" | jq -er .)
pod="pod/folio-$meeting"
phase() {
  printf '%s' "$1" | "${listener[@]}" sh -c 'cat > /tmp/meet/phase'
}
wait_for_call() {
  for attempt in {1..100}; do
    call=$(api "$url/$meeting")
    if jq -e '.connection | .errors != {} or .presentation.error or .freefall.state == "error"' <<<"$call" >/dev/null; then break; fi
    if jq -e "$1" <<<"$call" >/dev/null; then return; fi
    if jq -e '.connection.active == false' <<<"$call" >/dev/null; then break; fi
    sleep 1
  done
  jq '{connection,desktop,segments}' <<<"$call"
  return 1
}
check_audio() {
  wait_for_call ".connection.admitted and (.segments | length >= $1)"
  jq '.segments[-1]' <<<"$call"
  jq -e --argjson count "$1" '(.segments | length == $count) and .desktop == "stopped"
    and .connection.freefall == {"state":"ready"}
    and (.segments[-1] | .speaker == "Google Meet" and .lang == "en" and (.body | test("open.*browser"; "i")))' <<<"$call"
  [[ $(jq -r .desktop <<<"$call") == stopped ]]
}
check_audio 1
echo "Whisper saved private speaker playback without captions or a desktop"
phase rtc
check_audio 2
echo "Whisper separately saved the incoming WebRTC track without starting the graphical session"
kubectl -n folio-desktops wait --for=condition=Ready "$pod" --timeout=90s
kubectl -n folio-desktops exec "$pod" -- sh -ec 'test ! -e "$XDG_RUNTIME_DIR/activate"'

open_admin
agent-browser set viewport 1440 1040
agent-browser wait '#startDesktop:not([hidden]):enabled'
agent-browser wait '#shareScreen:enabled'
agent-browser wait --fn 'document.querySelector("#desktop").hidden && !document.querySelector("#desktop").hasAttribute("src")'
agent-browser screenshot "$RUNNER_TEMP/folio-demand-1440x1040.png"
agent-browser close
# No real model key in release CI. Addressed chat must reach Freefall and
# explicitly report the missing key, with no handler in the Listener.
phase request
wait_for_call '.connection.freefall.state == "unconfigured" and .desktop == "stopped"'
kubectl -n folio-desktops exec "$pod" -- sh -ec 'test ! -e "$XDG_RUNTIME_DIR/activate"'
echo "A new Meet request reached its own pod without a model or a shortcut"
tool() {
  api --json "$(jq -nc --arg name "$1" '{name:$name}')" "$url/$meeting/tool" | jq -e '. == true'
}
tool share_screen
wait_for_call '.desktop == "ready" and .connection.presentation.state == "sharing"'
echo "The share_screen tool started the graphical desktop and delivered nonblank video"
phase caption
wait_for_call '(.segments | length == 3) and .connection.freefall.state == "unconfigured"'
jq -e '(.segments[-1] | .speaker == "Test speaker" and .lang == null and .body == "Hey, Folio, open a browser.")' <<<"$call"
kubectl -n folio-desktops exec "$pod" -c gateway -- sh -ec \
  'swaymsg -s "$XDG_RUNTIME_DIR"/sway-ipc.*.sock -r -t get_tree' | \
  jq -e '[.. | objects | select(.app_id? == "netsurf-gtk")] | length == 0'
echo "No browser action without a model"
open_admin
agent-browser set viewport 1440 1040
agent-browser wait --fn 'document.querySelector("#desktop")?.contentDocument?.querySelector("canvas[data-live]") && /browser/i.test(document.querySelector("#feed").innerText)' --timeout 45000
agent-browser screenshot "$RUNNER_TEMP/folio-speech-1440x1040.png"
agent-browser close
tool stop_sharing
wait_for_call '.connection.presentation.state == "idle" and .desktop == "ready"'
# Require proof inside the page that the video ended and the browser API was restored.
phase confirm
"${listener[@]}" timeout 15s sh -ec 'until test -f /tmp/meet/stopped; do sleep 0.25; done'
tool leave
wait_for_call '.connection | .active == false and .state == "Disconnected" and .leaveReason == "Left Meet on request"'
kubectl -n folio-desktops wait --for=delete "$pod" --timeout=60s
echo "The Listener stopped the video, left and removed the meeting pod"
