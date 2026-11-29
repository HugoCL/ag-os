# 0001. ag-os has its own kernel and is not a fork of Cloudflare OS

Status. Accepted on 2026-11-29 by the maintainer.

## Context

ag-os wants the security model and the app model of Cloudflare OS, and it must not depend on workerd alone. The kernel of Cloudflare OS puts every workspace in a Durable Object and every app in a Facet. At commit `c09a7f9` it is 50,724 lines and names `DurableObject` 180 times. `docs/cloudflare-os.md` has the measurements.

## Decision

Write a kernel that is an ordinary server process and treat workerd as one of two runtimes. Study Cloudflare OS and port ideas from it, which its Apache-2.0 license allows.

## Consequences

- ag-os runs on a laptop, on a home server, and inside a company network with the same code.
- ag-os will not match the features of Cloudflare OS for a long time. Its kernel and frontend are about 170,000 lines.
- Hosting Cloudflare OS on workerd would give a working product sooner. That path was rejected because it keeps workerd as the base.
- A fork was rejected because the upstream changes fast and does not take outside contributions.
