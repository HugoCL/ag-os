# 0005. workerd runs inside a second boundary

Status. Proposed. Ticket 02 of the kernel spine chooses the boundary and completes this record.

## Context

The README of workerd says that workerd "is not a hardened sandbox" and that possibly malicious code must run inside a secure sandbox such as a virtual machine. The spike ran workerd directly on the host. An isolate with `globalOutbound: null` passed every probe of the escape suite. The suite did not test what happens after an escape from V8.

## Decision

The isolate driver puts each workerd process inside a second boundary, and one workerd process serves one workspace only. An escape then reaches one workspace and a sandbox with no network and no credentials. Inside that workspace the attacker can act as any of its isolate apps, because they share the process. The kernel accepts a call on a channel only for a process that it started on that channel, so the attacker cannot act as a container app or as an app of another workspace. A person who needs an app kept apart from the rest of its workspace after an escape runs it as a container.

A boundary is acceptable when a plain process inside it, which stands in for a guest that escaped from workerd, passes the network, host file, and host secret rows of the container suite. runc is the weakest boundary that ag-os supports. A production deployment should choose gVisor or a microVM runtime, because a container shares the kernel of the host.

## Open

- Which boundary. The candidates are a container that the kernel reaches through standard input and output, a container with a unix socket in a shared directory, and either one under gVisor.
- What runc leaves exposed, in words that a person who deploys ag-os can act on. The upstream text names a virtual machine.
- What the boundary costs in start time and memory.
