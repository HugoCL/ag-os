#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

failed=0
for runtime in container isolate; do
  node packages/conformance/src/bench.ts "$runtime" || failed=1
done
exit "$failed"
