# 02: Hide sourced action arguments from people who cannot read the sources

**What to build:** An action of an App built from sources shows its arguments, and can be decided, only to a person who can read those sources. The owner always can. An org admin who cannot read the sources sees the action without arguments and cannot decide it.

**Blocked by:** [01](./01-record-what-each-chat-and-app-was-built-from.md)

**Status:** in-progress

**Tracker:** https://github.com/HugoCL/ag-os/issues/45

- [ ] Confirm prerequisites are on `main`. Not met. Ticket 01 is open on `feat/data-requirements` and this branch stacks on it.
- [x] Limit edits to the kernel `store.ts` (`listActions` and `decideAction`), the action routes in `server.ts` and `shell-http.ts`, and the audit of a denial. Do not change the Shell. The only action routes are the `ControlApi` RPC methods in `server.ts`. `shell-http.ts` has none, so it is unchanged. The audit kind `action.refused` is added to `AuditKind` in `packages/protocol/src/store-api.ts`.
- [x] `listActions` returns the arguments of an action only when its App has no effective requirements or the caller passes `verifyRequirements` against them. The owner of the workspace always passes. An org admin who fails sees the action with its state and method and an empty argument list.
- [x] `decideAction` refuses a caller who fails the same check. The refusal names no source and no argument. The audit log records it with the opaque requirement reference of [ADR 0017](../../../docs/adr/0017-share-sourced-work-with-readers-of-its-sources.md).
- [x] The check uses the effective requirements of the action's App, so an App that holds or held a grant to a resource seeded from sources is covered.
- [x] An action of an App with no effective requirements behaves as it does today for owners and admins.
- [ ] Unit. Cover the behavior above and run `pnpm check`. Cover a checklist write on a sourced App, which carries the whole item list, a manual grant that persists its arguments, and an App that reaches sources only through a resource grant. An org admin without a policy grant gets no arguments and cannot decide. Add a control in which an admin with a grant sees the arguments and decides, and one in which the owner always does. The new tests pass. `pnpm check` cannot finish on macOS because the SQLite worker tests need a Linux host.
- [x] Live. With two users and the MCP fixture, let a sourced App propose a write that waits for approval. See the owner read and decide it. See an admin without a grant read the action without arguments and be refused on decision. Record a screenshot or video for operator review. The Shell has no action view, so the evidence is the transcript of the real kernel driven over RPC with an owner, an admin without a grant, and an admin with one.
- [x] Perf. Measure p95 of listing 100 actions on the parent and on this change with the same fixture. Fail above 5 ms added.
