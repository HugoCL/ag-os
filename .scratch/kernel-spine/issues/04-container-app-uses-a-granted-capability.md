# 04: Run a container app that uses a granted capability

**What to build:** The first app runs. A person starts an app with the container runtime, grants it a `kv` resource under a binding name, and invokes a method of the app that reads and writes through that binding. The person revokes the grant, the next call fails, and the person stops the app. The audit log has every step. The app has no network, no host files, and no host secrets.

Keep every layer as thin as the boxes below allow.

**Blocked by:** 03

**Status:** ready-for-agent

- [ ] The kernel stores processes, resources, and grants. A resource belongs to one workspace. A grant can link only an app and a resource of the same workspace, and each binding name is unique per app among live grants.
- [ ] A grant that names a resource of another workspace or of another org is refused. Each case has a test.
- [ ] `dispatch` is the only path from a guest to a resource. It refuses an unknown process, a stopped process, a missing grant, a revoked grant, and a method outside the resource type or outside the grant. It parses arguments and results with the schemas of the method.
- [ ] An error that reaches the guest has a code and a short message, with no host path and no stack.
- [ ] Each call writes one audit event in the same transaction as its effect.
- [ ] The `kv` resource type refuses a value above its size limit and a new key past its key limit.
- [ ] `packages/protocol` has the codec of the guest protocol with its five frames. It refuses a frame that is too large, is not JSON, or has an unknown shape. The result of a `call` has the three forms that `docs/architecture.md` defines.
- [ ] The container driver implements `RuntimeDriver`. The kernel hands it a `GuestCalls` object that is already bound to one process, so the driver never names a process. The kernel accepts a call on a channel only for the process that it started on that channel.
- [ ] The container has no network, a read-only root, no Linux capabilities, `no-new-privileges`, a non-root user, and the default limits of `docs/architecture.md`. A setting selects the container runtime.
- [ ] The guest shim loads an app that follows the app contract in `docs/architecture.md`. The guest app of the spike runs with no change to its logic.
- [ ] `packages/conformance` holds the escape and capability suite, ported from `spikes/runtime/harness`, and runs it against a driver through the kernel. Every row that asserts a block has a control. The decoy server works on Linux.
- [ ] `agos` has commands to start, stop, and invoke an app, to create a resource, and to create and revoke a grant.
- [ ] Unit. Each refusal above has a test, and `pnpm check` is green.
- [ ] Live. A scenario script drives `agos` through every step of the first paragraph and prints the audit events. Its output is in the pull request. The conformance suite for the container driver reports no FAIL and no UNPROVEN on CI.
- [ ] Perf. The bench reports `dispatch` inside the kernel, a capability call from the container app, and the container cold start, each against its budget in `spec.md`.

## Decisions already made

- The type sketch, the guest protocol, the app contract, and the default limits in `docs/architecture.md` are the contract.
- The sandbox channel uses the small guest protocol, not Cap'n Web. See `docs/adr/0004-small-guest-protocol.md`.
- The spike found that a bundle path chosen by the guest let it write a host file, and that a value Cap'n Web could not serialize crashed the host. Both must stay fixed. See finding 5 in `spikes/runtime/README.md`.
