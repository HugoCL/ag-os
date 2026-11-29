#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

export AGOS_STATE_DIR="$(mktemp -d)"
export AGOS_PORT="${AGOS_PORT:-8747}"
kernel=
stop_kernel() {
  if [ -n "$kernel" ]; then
    kill "$kernel" 2>/dev/null || true
    wait "$kernel" || true
    kernel=
  fi
}
trap 'stop_kernel; rm -rf "$AGOS_STATE_DIR"' EXIT
start_kernel() {
  node packages/kernel/src/main.ts --dev-local-owner &
  kernel=$!
  for _ in {1..100}; do
    if [ -f "$AGOS_STATE_DIR/owner.token" ]; then return; fi
    kill -0 "$kernel"
    sleep 0.1
  done
  echo "El kernel no inició." >&2
  return 1
}
agos() {
  echo "\$ agos $*" >&2
  local out
  out="$(node packages/cli/src/agos.ts "$@")"
  echo "$out" >&2
  printf '%s\n' "$out"
}
field() { node -e 'process.stdout.write(JSON.parse(process.argv[1]).id)' "$1"; }
sql() {
  local result
  result="$(agos app invoke "$1" sql "$2")"
  node -e 'const assert = require("node:assert/strict"); assert.deepEqual(JSON.parse(process.argv[1]), { status: "done", value: JSON.parse(process.argv[2]) });' "$result" "$3"
}

start_kernel
workspace=$(field "$(agos workspace create Taller)")
bundle=$(cd packages/conformance && field "$(node ../cli/src/agos.ts bundle upload sqlite-app.js)")
echo "\$ agos bundle upload sqlite-app.js -> $bundle" >&2
app=$(field "$(agos app create Notas "$workspace" "$bundle" container)")
resource=$(field "$(agos resource create "$workspace" sqlite)")
agos grant create "$app" "$resource" DB query,exec >/dev/null
first=$(field "$(agos app start "$app")")
sql "$first" '["exec","CREATE TABLE notes (text TEXT NOT NULL)"]' null
sql "$first" '["exec","INSERT INTO notes VALUES (?)",["hola durable"]]' null
agos app stop "$first" >/dev/null
second=$(field "$(agos app start "$app")")
test "$first" != "$second"
sql "$second" '["query","SELECT text FROM notes"]' '[{"text":"hola durable"}]'

echo "Reiniciando el kernel." >&2
stop_kernel
start_kernel
third=$(field "$(agos app start "$app")")
test "$second" != "$third"
sql "$third" '["query","SELECT text FROM notes"]' '[{"text":"hola durable"}]'
echo '$ agos audit list' >&2
node packages/cli/src/agos.ts audit list | node -e '
  for (const { sequence, kind, detail } of JSON.parse(require("node:fs").readFileSync(0, "utf8"))) {
    if (detail?.binding === "DB") console.log(sequence, kind, JSON.stringify(detail));
  }
'
