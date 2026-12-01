# 11: Let the agent propose a flow

**What to build:** A person describes a flow in a chat, and the agent proposes it. The owner sees the proposal on the canvas, changes it if needed, and confirms it. The agent never creates, enables, or runs a flow. This ticket is a follow-up outside the first release. The maintainer can drop it without touching the other tickets.

**Blocked by:** [07](./07-run-a-flow-by-hand.md), [10](./10-build-a-flow-on-a-canvas-in-the-shell.md)

**Status:** in-progress

**Tracker:** https://github.com/HugoCL/ag-os/issues/70

- [ ] Confirm prerequisites are on `main`.
  Stacked on ticket 10 (PR #89), which is not merged yet.
- [ ] Limit edits to `packages/agent/src/reply.ts`, a new `packages/agent/src/flow-spec.ts`, `packages/kernel/src/shell-http.ts`, `flows.ts`, `migrations.ts`, the requirements module of read-through sharing 01, `packages/shell/src/flows.tsx`, and `packages/shell/src/main.tsx`.
- [ ] Add the bounded tool `proposeFlow`, as `proposeApp` works. Its input is a FlowSpec with a bounded size. The kernel validates it with the same parser as 07 and refuses an App outside the chat's workspace.
- [ ] The kernel stores the proposal, owner-scoped, until the owner confirms or cancels it. Confirming creates the flow with that version, disabled. Name the record in the PR and add it to `GLOSSARY.md`.
- [ ] When the owner confirms a proposal made in a chat that read an Approved MCP source, the kernel copies the chat's data requirements onto the `flow`, in the same transaction as the confirm, and creates the flow disabled. Enabling a version is the growth event of the one helper of 07, not the confirm. The helper adds a link from the flow to each `app.invoke` of that version, so the requirements reach the Apps it invokes through the effective requirements function. Editing the proposal, a later version, or deleting the chat does not drop them. This ticket adds the `sourced-flow` growth event; ticket 07 does not register it.
- [ ] Add `flow` to the `subject_kind` list in the Data requirement row of `GLOSSARY.md`, which is `chat`, `app`, or `resource` today, when this ticket lands.
- [ ] The chat shows the proposal with **Revisar flujo**, which opens it on the canvas.
- [ ] Unit. Cover a valid proposal, a hostile FlowSpec, an App of another workspace refused with a control in which an App of the chat's workspace is accepted, a confirm by a non-owner refused, requirements copied from a sourced chat, a confirm that grows no App while the flow is disabled, requirements that reach the invoked Apps once a version is enabled, requirements that stay after the chat is deleted, and requirements that a later version of the flow still carries. Run `pnpm check`.
- [ ] Live. With `$control-ui` and the deterministic model endpoint, ask for a flow in a chat, open the proposal, confirm it, and run it. Record a video for operator review.
