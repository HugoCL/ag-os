#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

for image in node:26-slim node:26-alpine docker:29-cli; do
  if ! docker image inspect "$image" >/dev/null 2>&1; then
    docker pull "mirror.gcr.io/library/$image" >&2
    docker tag "mirror.gcr.io/library/$image" "$image"
  fi
done
docker build -q -t agos-milestone -f scripts/kernel-spine/milestone.Dockerfile . >&2

state=$(mktemp -d /tmp/agos-milestone.XXXXXXXX)
name=${state##*/}
inside="$name-inside"
outside="$name-outside"
fixture="$name-fixture"
cleanup() {
  docker rm -f "$fixture" >/dev/null 2>&1 || true
  docker network rm "$inside" "$outside" >/dev/null 2>&1 || true
  rm -rf "$state"
}
trap cleanup EXIT
docker network create --internal "$inside" >/dev/null
docker network create --internal "$outside" >/dev/null
docker run --pull=never -d --name "$fixture" --network "$outside" node:26-slim \
  node -e 'require("node:http").createServer((_, res) => res.end("agos-egress-control")).listen(8741, "0.0.0.0")' >/dev/null
ip=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$fixture")
url="http://$ip:8741/"
docker run --pull=never --rm --network "$outside" node:26-slim node --input-type=module -e '
  for (let i = 0; i < 50; ++i) {
    try {
      const response = await fetch(process.argv[1], { signal: AbortSignal.timeout(1000) });
      if (response.ok && await response.text() === "agos-egress-control") process.exit(0);
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("El control de red no respondió.");
' "$url"

docker run --pull=never --rm --network "$inside" --network-alias milestone.test \
  --user "$(id -u):$(id -g)" --group-add "$(stat -c %g /var/run/docker.sock)" \
  -v /var/run/docker.sock:/var/run/docker.sock -v "$state:$state" \
  -e HOME="$state" -e TMPDIR="$state" -e AGOS_STATE_DIR="$state/kernel" \
  agos-milestone node packages/kernel/src/milestone.ts "$inside" "$url"
