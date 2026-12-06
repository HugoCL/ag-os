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
# pnpm 12 ships a native binary through platform packages, so unpacking the registry
# tarball no longer yields bin/pnpm.mjs. Install the pinned version with npm instead.
RUN npm install --global "pnpm@$(node -p 'require("./package.json").packageManager.split("@")[1]')" \
  && pnpm install --frozen-lockfile
COPY spikes/runtime/harness/app/ spikes/runtime/harness/app/
COPY scripts/kernel-spine/ scripts/kernel-spine/
