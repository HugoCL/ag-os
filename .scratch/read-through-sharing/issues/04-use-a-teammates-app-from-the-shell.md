# 04: Use a teammate's app from the Shell

**What to build:** An owner shares a running, unpublished App with a named teammate. The teammate opens it in the Shell and uses it. A sourced App opens only for a teammate who can read its sources.

**Blocked by:** [01](./01-record-what-each-chat-and-app-was-built-from.md), [02](./02-hide-sourced-action-arguments-from-people-who-cannot-read-the-sources.md), [ADR 0018](../../../docs/adr/0018-let-a-teammate-use-a-live-app.md) accepted

**Status:** blocked

- [ ] Confirm prerequisites are on `main`.
- [ ] Limit edits to the kernel `app-access.ts`, `recipient-grants.ts`, `server.ts` (the app runner), `kernel.ts`, `store.ts`, and the `dispatch` audit, the app routes in `shell-http.ts`, the migration, and the Shell `apps.tsx` and `main.tsx`. Leave the App Gateway on its owner-only path until 05.
- [ ] Add the kind `app_share` to `recipient_grant`. That needs a migration that widens the kind check. `blueprint_install` references `recipient_grant` by foreign key, so the migration rebuilds the table without breaking those rows. One share names one same-org user and one App. The recipient cannot reshare and gets no workspace, resource, grant, Bundle, process, publication, or access-policy management.
- [ ] Add `AppAccess.decide(user, appId)`, which returns `owner`, `recipient(shareId)`, or `denied`. A recipient passes only when the share is live, the App exists, and `verifyRequirements` passes against the App's effective requirements now. The Shell app routes use it on every request.
- [ ] A recipient never gets a process of their own. The kernel invokes the owner's App process through one internal path bound to the App, the share, and the operations the trusted renderer allows. The process keeps the owner's scope. The audit event of each call records the recipient as the person acting, in `on_behalf_of` or a caller field. The owner checks of RPC start and invoke in `Kernel.#find` and `store.ts` stay unchanged.
- [ ] The recipient opens an unpublished App at `/shell/shared-apps/<shareId>` with the trusted renderer. The Shell still refuses to serve a published App.
- [ ] The recipient has one level, **usar**. A write goes through `dispatch` with the existing grant rules, so a write that waits for approval waits for the owner. The audit log attributes each call to the recipient.
- [ ] The owner shares from the app, sees who has access, and revokes. The dialog says, in Spanish, what **usar** allows and that revoking does not undo what the teammate already wrote. Use the Precise primitives that exist.
- [ ] Revoking the share denies the recipient's next request. Growth of the App's effective requirements ends the recipient's sessions, and the next request is allowed only if the recipient passes the new set. A failing recipient sees "No tienes acceso a las fuentes de este contenido". The message names no source, and a denied recipient sees no App title in a listing or an error.
- [ ] The Shell route rechecks the share, its requirement version, and the current policy after the App answers and before the result is serialized. A request whose authorization lapsed while it ran returns the denial, not the data.
- [ ] The kernel audits each denial with the opaque requirement reference, never a source id or label.
- [ ] Sharing a sourced App as a Blueprint stays refused.
- [ ] Unit. Cover the behavior above for a source-free App and a sourced App, and run `pnpm check`. Cover the owner path, a recipient of another org, a revoked share, and a write that waits for approval. Cover a revoke and a ledger growth while a request is pending. Add denied-recipient tests for list and error responses. Add a control in which an entitled recipient succeeds, and one in which growth does not deny a recipient who is entitled to every new requirement. Add upgrade tests in both landing orders with [03](./03-share-a-sourced-chat-snapshot.md), with existing snapshots and installed Blueprints.
- [ ] Live. With two users, share a source-free app, operate it as the recipient, and see the writes under the recipient in the audit log. With the MCP fixture, open a sourced app as an entitled teammate and see a non-entitled teammate refused. Revoke and see access end. Record a screenshot or video for operator review.
- [ ] Perf. Measure p95 of the first app read on the parent and on this change with the same fixture. Fail above 5 ms added on the recipient path, and above a 20% regression on the owner path.
