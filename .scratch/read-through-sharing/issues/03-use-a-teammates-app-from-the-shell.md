# 03: Use a teammate's app from the Shell

**What to build:** An owner shares a running, unpublished App with a named teammate. The teammate opens it in the Shell and uses it. A sourced App opens only for a teammate who can read its sources.

**Blocked by:** [01](./01-record-what-each-chat-and-app-was-built-from.md), [ADR 0018](../../../docs/adr/0018-let-a-teammate-use-a-live-app.md) accepted

**Status:** blocked

- [ ] Confirm prerequisites are on `main`.
- [ ] Limit edits to the kernel `app-access.ts` and `recipient-grants.ts`, the app routes in `shell-http.ts`, and the Shell `apps.tsx` and `main.tsx`. Leave the App Gateway on its owner-only path until 04.
- [ ] Add the kind `app_share` to `recipient_grant`, which needs a migration that widens the kind check. One share names one same-org user and one App. The recipient cannot reshare and gets no workspace, resource, grant, Bundle, process, publication, or access-policy management.
- [ ] Add `AppAccess.decide(user, appId)`, which returns `owner`, `recipient(shareId)`, or `denied`. A recipient passes only when the share is live, the App exists, and `verifyRequirements` passes against the App's ledger now. The Shell app routes use it on every request.
- [ ] The recipient opens an unpublished App at `/shell/shared-apps/<shareId>` with the trusted renderer. The Shell still refuses to serve a published App.
- [ ] The recipient has one level, **usar**. A write goes through `dispatch` with the existing grant rules, so a write that waits for approval waits for the owner. The audit log attributes each call to the recipient.
- [ ] The owner shares from the app, sees who has access, and revokes. The dialog says, in Spanish, what **usar** allows and that revoking does not undo what the teammate already wrote. Use the Precise primitives that exist.
- [ ] Revoking the share, or growth of the App's ledger, denies the recipient's next request. A failing recipient sees "No tienes acceso a las fuentes de este contenido". The message names no source.
- [ ] Sharing a sourced App as a Blueprint stays refused.
- [ ] Unit. Cover the behavior above for a source-free App and a sourced App, and run `pnpm check`. Cover the owner path, a recipient of another org, a revoked share, and a write that waits for approval. Add a control in which an entitled recipient succeeds.
- [ ] Live. With two users, share a source-free app, operate it as the recipient, and see the writes under the recipient in the audit log. With the MCP fixture, open a sourced app as an entitled teammate and see a non-entitled teammate refused. Revoke and see access end. Record a screenshot or video for operator review.
- [ ] Perf. Measure p95 of the first app read on the parent and on this change with the same fixture. Fail above 5 ms added on the recipient path, and above a 20% regression on the owner path.
