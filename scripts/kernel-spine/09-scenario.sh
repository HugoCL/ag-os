#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

unset AGOS_URL AGOS_API_TOKEN
export AGOS_STATE_DIR="$(mktemp -d)"
export AGOS_PORT="${AGOS_PORT:-8749}"
node packages/kernel/src/main.ts --dev-local-owner &
kernel=$!
trap 'kill "$kernel" 2>/dev/null || true; wait "$kernel" || true; rm -rf "$AGOS_STATE_DIR"' EXIT
for _ in {1..100}; do
  if [ -f "$AGOS_STATE_DIR/owner.token" ]; then break; fi
  kill -0 "$kernel"
  sleep 0.1
done
if [ ! -f "$AGOS_STATE_DIR/owner.token" ]; then
  echo "El kernel no inició." >&2
  exit 1
fi

agos() {
  echo "\$ agos $*" >&2
  local out
  out="$(node packages/cli/src/agos.ts "$@")" || return 1
  printf '%s\n' "$out" >&2
  printf '%s\n' "$out"
}
field() { node -e 'const v = JSON.parse(process.argv[1])[process.argv[2]]; if (typeof v !== "string") process.exit(1); process.stdout.write(v);' "$1" "$2"; }

workspace=$(field "$(agos workspace create Taller)" id)
bundle=$(cd spikes/runtime/harness/app && field "$(node ../../../../packages/cli/src/agos.ts bundle upload server.js probes.js)" id)
echo "\$ agos bundle upload server.js probes.js -> $bundle" >&2
app=$(field "$(agos app create Notas "$workspace" "$bundle" container)" id)
resource=$(field "$(agos resource create "$workspace" kv)" id)
grant=$(field "$(agos grant create "$app" "$resource" NOTES get,put manual)" id)
guest=$(field "$(agos app start "$app")" id)
action=$(field "$(agos app invoke "$guest" callNotes '["put",["saludo","hola con aprobación"]]')" pending)
test "$(agos app invoke "$guest" getNote '["saludo"]')" = null
listed=$(agos action list "$workspace")
node -e 'const assert = require("node:assert/strict"); const [listed, id, grantId] = process.argv.slice(1); assert.deepEqual(JSON.parse(listed), [{ id, grantId, method: "put", args: ["saludo", "hola con aprobación"], state: "proposed" }]);' "$listed" "$action" "$grant"
test "$(field "$(agos action approve "$action")" state)" = applied
test "$(agos app invoke "$guest" getNote '["saludo"]')" = '"hola con aprobación"'
agos app stop "$guest" >/dev/null
verified=$(agos audit verify)
node -e 'const { verified } = JSON.parse(process.argv[1]); if (!Number.isSafeInteger(verified) || verified < 1) process.exit(1);' "$verified"
