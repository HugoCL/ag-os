# 0002. The kernel is a Node process in TypeScript with SQLite

Status. Accepted on 2026-11-29 by the maintainer.

## Context

Apps that agents write are JavaScript or TypeScript. Cap'n Web and the agent loop that Cloudflare OS uses are TypeScript too. Node 26 runs TypeScript files directly and ships SQLite as `node:sqlite`.

## Decision

Write the kernel in TypeScript and run it on Node 26. Keep control data in one SQLite database. Run on one machine first.

## Consequences

- One language covers the kernel, the guest shim, and the apps.
- A deployment is one process and one data directory, which suits a closed environment.
- High availability and a database server are not designed. Storage sits behind a small module so that it can change later.
- Rust was rejected for now. It gives a static binary and stricter types, and it loses the TypeScript pieces and slows the work.
