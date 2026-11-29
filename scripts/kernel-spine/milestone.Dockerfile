FROM docker:29-cli AS docker
FROM node:26-slim
COPY --from=docker /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates gcc libc6-dev libsqlite3-dev python3 \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /agos
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/ packages/
RUN node --input-type=module -e '\
  import { readFileSync, writeFileSync } from "node:fs"; \
  const version = JSON.parse(readFileSync("package.json")).packageManager.split("@")[1]; \
  const response = await fetch(`https://registry.npmjs.org/pnpm/-/pnpm-${version}.tgz`); \
  if (!response.ok) throw new Error(`pnpm: ${response.status}`); \
  writeFileSync("/tmp/pnpm.tgz", Buffer.from(await response.arrayBuffer()));' \
  && mkdir /opt/pnpm \
  && tar -xzf /tmp/pnpm.tgz -C /opt/pnpm --strip-components=1 \
  && rm /tmp/pnpm.tgz \
  && node /opt/pnpm/bin/pnpm.mjs install --frozen-lockfile
COPY spikes/runtime/harness/app/ spikes/runtime/harness/app/
COPY scripts/kernel-spine/ scripts/kernel-spine/
