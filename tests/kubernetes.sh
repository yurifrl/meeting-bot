#!/bin/bash
# This creates a temporary meeting only on the disposable GitHub Actions cluster.
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "$(kubectl config current-context)" == kind-folio-ci ]]
kubectl create namespace folio
password=$(openssl rand -hex 30)
echo "::add-mask::$password"
kubectl -n folio create secret generic folio-admin --from-literal=ADMIN_PASSWORD="$password"
helm install folio charts/meeting -n folio -f k8s/values.yaml \
  --set adminOrigin=https://localhost:8443,adminSecret=folio-admin,googleSecret=folio-admin,postgres.enabled=true --wait --timeout 4m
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
agent-browser --executable-path "$(command -v google-chrome)" --args "--ignore-certificate-errors-spki-list=$pin" open "$url"
agent-browser fill 'input[type=password]' "$password"
agent-browser click 'button'
agent-browser wait '#createDialog[open]'
agent-browser fill 'input[name=title]' 'CI desktop'
agent-browser click '#startCall'
agent-browser wait '#desktopPanel:not([hidden])'
agent-browser wait '#desktop[src]' --timeout 90000
desktop_ip=$(kubectl -n folio-desktops get pods -l app=folio-desktop -o jsonpath='{.items[0].status.podIP}')
kubectl -n folio exec deploy/folio-server -c server -- bun -e '
const ws = new WebSocket("ws://" + process.argv[1] + ":6080/websockify", ["binary"]);
ws.binaryType = "arraybuffer";
ws.onopen = () => console.log("Connected to websockify");
ws.onmessage = ({data}) => {
  console.log("Received desktop greeting", data.byteLength, new TextDecoder().decode(data).startsWith("RFB"));
  ws.close();
};
ws.onerror = e => console.log("WebSocket error", e.message);
ws.onclose = e => { console.log("Desktop closed", e.code); process.exit(0) };
setTimeout(()=>{ console.log("No desktop greeting");process.exit(0) },5000);
' "$desktop_ip"
kubectl -n folio-desktops exec "$(kubectl -n folio-desktops get pods -l app=folio-desktop -o name)" -- python3 -c '
import socket
try:
    with socket.create_connection(("127.0.0.1",5900),5) as s:
        print("RFB available",s.recv(12).startswith(b"RFB"))
except OSError as err:
    print("RFB unavailable",err)
'
for retry in $(seq 1 12); do
  if agent-browser eval 'document.querySelector("#desktop")?.contentDocument?.querySelector("canvas")?.width === 1280' | grep -qx true; then
    echo 'Authenticated noVNC received the desktop framebuffer'
    break
  fi
  if ((retry % 10 == 0)); then
    agent-browser eval 'document.querySelector("#desktopState")?.textContent'
    agent-browser eval '(() => {const page=document.querySelector("#desktop").contentWindow;return {url:page.location.pathname,body:page.document.body.innerText.slice(0,70),canvases:Array.from(page.document.querySelectorAll("canvas"),c=>[c.width,c.height]),assets:page.performance.getEntriesByType("resource").map(e=>[e.name.split("/").pop(),e.responseStatus])}})()'
    kubectl -n folio-desktops get pods
  fi
  if agent-browser eval 'document.querySelector("#desktop")?.contentDocument?.querySelector("button")?.hidden === false' | grep -qx true; then break; fi
  sleep 2
done
agent-browser eval 'document.querySelector("#desktop").contentDocument.body.innerText.slice(0,100)'
docker logs folio-ingress 2>&1 | grep -E '(desktop|vnc|screen|credentials|\.js )' | tail -n 15 || true
kubectl logs -n folio-desktops -l app=folio-desktop --tail 65
agent-browser eval 'document.querySelector("#desktop")?.contentDocument?.querySelector("canvas")?.height === 720' | grep -qx true
[[ "$(kubectl -n folio-desktops get pods -l app=folio-desktop -o name | wc -l)" == 1 ]]
pod=$(kubectl -n folio-desktops get pods -l app=folio-desktop -o name)
agent-browser close
kubectl -n folio-desktops wait --for=delete "$pod" --timeout=140s
