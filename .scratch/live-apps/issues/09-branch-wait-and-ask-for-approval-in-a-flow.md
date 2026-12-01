# 09: Branch, wait, and ask for approval in a flow

**What to build:** A flow takes a different path depending on a step's result, waits a fixed time, and stops to ask the owner before it goes on.

**Blocked by:** [07](./07-run-a-flow-by-hand.md), [08](./08-start-a-flow-on-a-schedule-or-a-change.md), whose scheduler loop also wakes a `delay`

**Status:** in-progress

**Tracker:** https://github.com/HugoCL/ag-os/issues/68

- [ ] Confirm prerequisites are on `main`.
- [ ] Limit edits to `packages/kernel/src/flows.ts`, `flow-spec.ts`, `migrations.ts`, `server.ts`, `packages/protocol/src/store-api.ts`, and `packages/cli/src/agos.ts`.
- [ ] Register `branch`. It compares a value found by JSON pointer in the run input or the output of a graph predecessor with a constant, by `equals`, `not_equals`, `less_than`, `greater_than`, or `exists`, and follows the edge of the first comparison that holds, or a default edge. There is no expression language.
- [ ] The edge that a `branch` follows is active, and its other edges are inactive. A `branch` moves from `ready` to `done` when the kernel evaluates it. A step runs when its incoming edge is active. A step that only inactive edges reach is `skipped`, and the run records it. In version 1 the parser refuses a FlowSpec in which a node after a `branch` has more than one incoming edge.
- [ ] Register `delay`, from one minute to 30 days. The step is `waiting` until the time passes, across restarts. The scheduler loop of 08 wakes it. After a delay or an approval, the kernel checks that the flow is enabled before it admits the next step, as in 07.
- [ ] Register `approval`. The step is `waiting`, and the wait and its decision live on `flow_step`, in columns added by a migration. They are not rows of the `action` table, which needs a grant and a process. Only the workspace owner decides it. Approved moves the step to `done`. Denied moves it to `failed`, and the run fails.
- [ ] A waiting run does not count toward the 10 runs in flight. At most 100 runs wait per workspace.
- [ ] Add `agos flow approve` and `agos flow deny`.
- [ ] Unit. Cover each comparison, the default edge, a skipped step, a refused fan-in after a `branch`, a delay across a restart, an approval decided by the owner, and an approval refused to a non-owner, with a control in which the owner's same decision succeeds. Cover the waiting limit. Run `pnpm check`.
- [ ] Live. With `$control-cli`, run a flow that branches on a checklist count, waits one minute, and asks for approval. Approve it with `agos flow approve` and show the finished run.
