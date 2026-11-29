#!/usr/bin/env bash
# Ticket 04 live check: drives agos against a real kernel and the container runtime.
# Usage: scripts/kernel-spine/04-scenario.sh   (needs Docker; AGOS_CONTAINER_RUNTIME picks the OCI runtime)
set -euo pipefail
cd "$(dirname "$0")/../.."
export AGOS_STATE_DIR="$(mktemp -d)"
export AGOS_PORT="${AGOS_PORT:-8741}"
chmod 700 "$AGOS_STATE_DIR"
node packages/kernel/src/main.ts --dev-local-owner &
kernel=$!
trap 'kill $kernel 2>/dev/null; wait $kernel 2>/dev/null; rm -rf "$AGOS_STATE_DIR"' EXIT
until [ -f "$AGOS_STATE_DIR/owner.token" ]; do sleep 0.1; done

agos() {
  echo "\$ agos $*" >&2
  local out
  out="$(node packages/cli/src/agos.ts "$@")" || return 1
  echo "$out" >&2
  echo "$out"
}
field() { node -e 'process.stdout.write(String(JSON.parse(process.argv[1])[process.argv[2]]))' "$1" "$2"; }

app_dir=spikes/runtime/harness/app
workspace=$(field "$(agos workspace create Taller)" id)
bundle=$(cd "$app_dir" && field "$(node ../../../../packages/cli/src/agos.ts bundle upload server.js probes.js)" id)
echo "\$ agos bundle upload server.js probes.js   (in $app_dir) -> $bundle" >&2
app=$(field "$(agos app create Notas "$workspace" "$bundle" container)" id)
resource=$(field "$(agos resource create "$workspace" kv)" id)
grant=$(field "$(agos grant create "$app" "$resource" NOTES get,put)" id)
process=$(field "$(agos app start "$app")" id)
agos app invoke "$process" bindings >/dev/null
agos app invoke "$process" putNote '["saludo","hola desde el contenedor"]' >/dev/null
agos app invoke "$process" getNote '["saludo"]' >/dev/null
agos grant revoke "$grant" >/dev/null
if agos app invoke "$process" getNote '["saludo"]' >/dev/null; then
  echo "FALLA: la llamada después de revocar tuvo éxito" >&2
  exit 1
fi
agos app stop "$process" >/dev/null
echo "\$ agos audit list" >&2
node packages/cli/src/agos.ts audit list |
  node -e 'for (const e of JSON.parse(require("fs").readFileSync(0, "utf8"))) console.log(String(e.sequence).padStart(3), e.kind.padEnd(16), e.subjectId, e.detail === undefined ? "" : JSON.stringify(e.detail))'
