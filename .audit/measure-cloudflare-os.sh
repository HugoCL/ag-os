#!/usr/bin/env bash
set -euo pipefail

repo="${1:?usage: measure-cloudflare-os.sh <path to a cloudflare/cloudflare-os checkout>}"
cd "$repo"

lines() {
  fd -e ts -e tsx -E '__tests__' -E '__integration__' -E 'generated' . "$1" | xargs cat | wc -l | tr -d ' '
}

refs() {
  rg -c "$1" packages/workshop-backend/src -g '!**/__tests__/**' | awk -F: '{s+=$2} END {print s+0}'
}

echo "commit: $(git log -1 --format='%H %cd' --date=short)"
echo
echo "source lines, tests and generated files excluded"
for p in workshop-backend workshop-frontend workshop-shared gatekeeper-kit; do
  echo "  $p: $(lines "packages/$p/src")"
done
echo "  workshop-backend/src/overseer.ts: $(wc -l < packages/workshop-backend/src/overseer.ts | tr -d ' ')"
echo
echo "workerd API references in workshop-backend/src"
for pat in 'DurableObject' 'ctx\.storage' 'WorkerEntrypoint' 'transactionSync' 'ctx\.facets'; do
  echo "  $pat: $(refs "$pat")"
done
echo
echo "gatekeeper packages, the kit included: $(ls -d packages/gatekeeper-* | wc -l | tr -d ' ')"
echo "bundled blueprints: $(ls packages/bundled-blueprints/blueprints | tr '\n' ' ')"
echo "agent tools: $(rg -o 'name: "[a-zA-Z]+"' packages/workshop-backend/src/agent.ts | sort -u | sed 's/name: //' | tr -d '"' | tr '\n' ' ')"
