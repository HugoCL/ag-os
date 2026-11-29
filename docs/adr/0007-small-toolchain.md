# 0007. The toolchain stays small

Status. Accepted on 2026-11-29.

## Context

ag-os is a security product. Every dependency is code that runs with the authority of the kernel or of the build. The maintainer runs pnpm with a hardened policy, which `pnpm-workspace.yaml` copies into the repository.

## Decision

Node runs the TypeScript files directly, so there is no build step. Tests use `node:test`. SQLite is `node:sqlite`. A new dependency needs a reason in its pull request, and a version that is at least three days old.

## Consequences

- The compiler settings allow only syntax that Node can strip.
- Code that runs inside workerd or inside a container image is prepared with `module.stripTypeScriptTypes`, not with a bundler.
- Some comfort is lost, such as a watch mode with a rich reporter.
