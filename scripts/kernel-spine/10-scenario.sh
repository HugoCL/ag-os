#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
AGOS_OIDC_LIVE=1 AGOS_ADMIN_LIVE=1 node --test --test-reporter=spec \
  --test-name-pattern='admin CLI scenario' packages/kernel/src/organization.test.ts
