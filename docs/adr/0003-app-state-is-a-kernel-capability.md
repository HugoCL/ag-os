# 0003. App state is a kernel capability

Status. Accepted on 2026-11-29.

## Context

Cloudflare OS gives each app a SQLite database through a workerd Facet. A container has no Facet. If each runtime stored state its own way, an app could not move between runtimes, and backup, quota, and snapshot would exist twice.

## Decision

The kernel owns one SQLite file per app and exposes it as the `sqlite` resource type. A runtime driver stores nothing.

## Consequences

- State works the same way under every runtime. The spike proved it for both.
- A snapshot of an app is a copy of one file.
- Every query crosses the channel to the kernel. The spike bench measured a median of 0.2 to 0.3 ms for `select 1`, with the query on the main thread of the kernel. The number is `dbCallMs` in `spikes/runtime/results/bench-both.json`.
- Raw SQL from a guest is a risk. The kernel must deny operations inside SQLite and must keep queries off its main thread. Ticket 07 does both.
