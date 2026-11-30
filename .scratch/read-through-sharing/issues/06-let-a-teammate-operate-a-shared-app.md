# 06: Let a teammate operate a shared app

**What to build:** An owner can give a teammate the `user` level on an App share, in the Shell and at the published address. The teammate can then invoke write operations. A write that needs approval waits for the owner, and the audit log names the teammate. This ticket can be dropped without touching 01 to 05.

**Blocked by:** [05](./05-use-a-shared-app-at-its-published-address.md). Also blocked by live-apps tickets 01 (invocation ids) and 02 (per-App writer gate, `read_only_caller`) from ADR 0020 on branch `t3/convex-backend-multiplayer-flows`.

**Status:** open

**Tracker:** https://github.com/HugoCL/ag-os/issues/49

- [ ] Confirm prerequisites are on `main`.
- [ ] Limit edits to the kernel `app-access.ts`, `recipient-grants.ts`, `store.ts`, `server.ts`, `kernel.ts`, and `app-gateway.ts`, the app routes in `shell-http.ts`, and the Shell share dialog in `apps.tsx`. Do not add a migration unless 04 left the `level` column without the `user` value.
- [ ] The owner can pick `user` when sharing and can change a share between `reader` and `user`. A change of level ends the recipient's sessions on both surfaces, and the next request runs under the new level.
- [ ] A `user` invocation can reach write methods. A write goes through `dispatch` with the existing grant rules and the existing approval path. A write that waits for approval stays in the owner's queue, and the owner decides it. The recipient cannot decide it.
- [ ] The audit event of each call names the recipient as the person acting. Owner authority and recipient attribution stay distinct. A write by the owner is attributed to the owner.
- [ ] The Shell path and the App Gateway both serve the `user` level. The checks of 04 and 05 hold for it, including the recheck of the share, its level, its requirement version, and the current policy before the result is serialized.
- [ ] The dialog says, in Spanish, "Puede usar la app y cambiar su estado." It says that a change that needs aprobación waits for the owner. It says that revoking or lowering the level does not undo what the teammate already wrote.
- [ ] Downgrading a share to `reader` makes `dispatch` refuse the recipient's next write. A write that was already waiting for approval stays in the owner's queue.
- [ ] Unit. Cover the behavior above on both surfaces and run `pnpm check`. A `user` write succeeds and the audit event names the recipient. A write that needs approval waits and only the owner decides it. A downgrade to `reader` refuses the next write, and the test fails without the level check. Add a control in which the same write by the owner succeeds, and one in which a `reader` write is refused.
- [ ] Live. With two users, share a checklist app at `user`. See the recipient check off an item, see the owner see it, and see the audit log name the recipient. Downgrade to `reader` and see the next write refused. Record a screenshot or video for operator review.
- [ ] Perf. Measure p95 of a write on the parent and on this change with the same fixture. Fail above 5 ms added on the recipient path.
