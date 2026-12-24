#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"

# Never use the workstation's default Kubernetes context.
export KUBECONFIG="$PWD/.local/folio-meet.kubeconfig"
cluster=folio-meet
kube=(kubectl --kubeconfig "$KUBECONFIG" --context "$cluster" -n folio)
endpoint=$("${kube[@]}" config view --minify -o jsonpath='{.clusters[0].cluster.server}')
if [[ ! "$endpoint" =~ ^https://127\.0\.0\.1:[0-9]+$ ]]; then
  echo "Expected the local folio-meet API on loopback." >&2
  exit 1
fi
"${kube[@]}" get node "$cluster" -o name >/dev/null

ports=(14782:4781)
tailnet=""
if [[ -f .local/tailnet.json ]]; then
  ports+=(4786:4786)
  tailnet=folio-tailnet
fi
case "${1:-}" in
  forward)
    exec "${kube[@]}" port-forward --address 127.0.0.1 deployment/folio-server "${ports[@]}"
    ;;
  deploy) ;;
  *) echo "Usage: bash local-kubernetes.sh deploy|forward" >&2; exit 2 ;;
esac

"${kube[@]}" create namespace folio --dry-run=client -o yaml | "${kube[@]}" apply --server-side -f -
# Parse quoted values without sourcing .env or putting credentials on the command line.
node -e '
  const env = require("node:util").parseEnv(require("node:fs").readFileSync(".env", "utf8"));
  const data = {};
  for (const key of ["GOOGLE_ACCOUNT_1_EMAIL", "GOOGLE_ACCOUNT_1_PASSWORD"]) {
    if (!env[key]?.trim()) throw Error("Missing " + key + " in .env");
    data[key] = Buffer.from(env[key]).toString("base64");
  }
  console.log(JSON.stringify({apiVersion:"v1", kind:"Secret", metadata:{name:"folio-google"}, data}));
' | "${kube[@]}" apply --server-side -f -
if [[ -n "$tailnet" ]]; then
  "${kube[@]}" create secret generic "$tailnet" --from-file=.local/tailnet.json --dry-run=client -o yaml |
    "${kube[@]}" apply --server-side -f -
fi
helm upgrade --install folio charts/meeting --kubeconfig "$KUBECONFIG" --kube-context "$cluster" \
  --namespace folio -f charts/meeting/values-local.yaml --set-string "tailnetSecret=$tailnet" --wait
