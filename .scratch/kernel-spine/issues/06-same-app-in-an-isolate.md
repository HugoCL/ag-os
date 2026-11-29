# 06: Run the same app in an isolate

**What to build:** The bundle from ticket 04 runs with the isolate runtime, unchanged. A person chooses the runtime when creating the app, and everything else works the same way. The isolate driver runs apps as workerd dynamic workers with no network, inside the second boundary that ticket 02 chose. One workerd process serves one workspace.

**Blocked by:** 02, 05

**Status:** ready-for-agent

- [ ] One bundle runs under both runtimes with no change, and the scenario script of ticket 04 passes with the isolate runtime.
- [ ] Two apps of one workspace share a workerd process. Two workspaces never do. A test shows the separate processes.
- [ ] The kernel accepts a call on a supervisor channel only for a process that it started on that channel. A call that names a process of another workspace is refused. A call that names a container process of the same workspace is refused. Each case has a test.
- [ ] The channel between the kernel and the supervisor accepts only the kernel. A test connects as another local process and is refused, and its control connects with the right credential and works.
- [ ] The supervisor takes the identity of a process from its own binding, never from an argument that the app controls.
- [ ] A busy loop or a memory balloon in one isolate app never delays the kernel and never affects an app of another workspace. These two rows allow no exception.
- [ ] Inside one workspace, the driver may restart the workerd process of that workspace to stop an app, if ticket 02 found no narrower way. After the restart the other apps of the workspace answer again and their state is intact.
- [ ] The isolate driver passes every other row of the conformance suite. Each row of ticket 05 that it cannot pass is listed in `docs/architecture.md` with its reason and with what a deployment loses.
- [ ] After `stop`, a capability call from the app fails and the driver refuses to invoke it.
- [ ] Unit. `pnpm check` is green.
- [ ] Live. The conformance suite for the isolate driver reports no FAIL on CI. Every UNPROVEN row is listed in the pull request with the reason.
- [ ] Perf. The bench reports the isolate cold start in a running workspace process, the start of the first app in a new workspace, and a capability call from the isolate app, each against its budget in `spec.md`.

## Decisions already made

- The shape of the second boundary comes from `docs/adr/0005-workerd-inside-a-second-boundary.md`, as ticket 02 left it. If that record says no variant works, stop and tell the maintainer.
- The second boundary is around a workspace, not around an app. After an escape from workerd, an attacker can act as any isolate app of that workspace, and as no container app. A person who needs an app kept apart from the rest of its workspace after such an escape chooses the container runtime for it.
- The spike driver in `spikes/runtime/drivers/workerd` shows the workerd config that works. Read it, and do not copy its unauthenticated sockets.
