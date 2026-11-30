# 03: Share a sourced chat snapshot with a teammate who can read its sources

**What to build:** The owner of a chat that read approved sources previews a snapshot, picks a named teammate, and sends it. The teammate opens it only if they can read every source the chat read. Otherwise the owner and the teammate see a message that names no source.

**Blocked by:** [01](./01-record-what-each-chat-and-app-was-built-from.md)

**Status:** in-progress

**Tracker:** https://github.com/HugoCL/ag-os/issues/46

- [ ] Confirm prerequisites are on `main`.
- [ ] Limit edits to the kernel `RecipientGrants` and `chat-shares.ts`, the wiring in `store.ts` and `server.ts`, the migration, the route in `shell-http.ts`, and the Shell share dialog in `chat-sharing.tsx` and the recipient view.
- [x] Add a migration that gives `recipient_grant` a `requirements` column. Pre-feature rows default to an empty set. That is right, because they were issued only for source-free chats.
- [x] Wire the policy into `RecipientGrants`. `store.ts` builds `RecipientGrants` separately from the source policy, and `server.ts` builds the policy. The recipient check needs both. State in the PR how the policy snapshot reaches `RecipientGrants`, and keep one policy reader.
- [x] `RecipientGrants` stores the requirement set of the snapshot in the `recipient_grant` row at issue time. `RecipientGrants.read` checks it with `verifyRequirements` against the current policy on every read. No caller can read a payload without the check. A snapshot with an empty set passes, so earlier source-free shares keep working.
- [x] The share preview lists the labels of the sources the chat read. When the recipient fails the check, the owner sees "Esta persona no puede leer todas las fuentes de este chat" and the grant is not issued. The message names no source.
- [x] A recipient who fails the check on a read sees "No tienes acceso a las fuentes de este contenido". The message names no source. A denied recipient sees no chat title or source name in the recipient's share list or in an error response.
- [x] The kernel audits each denial with the opaque requirement reference, the sha256 of the requirement row. It never writes a source id, a label, an excerpt, or a credential.
- [x] Removing the recipient's grant from `AGOS_MCP_POLICY_FILE` denies the recipient's next read. Nothing is cached across requests.
- [x] A sourced Blueprint stays refused. The owner is never checked against their own chat.
- [ ] Unit. Cover the behavior above and run `pnpm check`. Add a control in which an entitled recipient reads the same snapshot. Add denied-recipient tests for the list and error responses. Add an upgrade test from the previous `user_version` with existing snapshots and installed Blueprints, and the `blueprint_install` foreign key stays valid. The two landing orders with [04](./04-let-a-teammate-read-a-live-app-from-the-shell.md) are tested by whichever of the two lands second (see the spec); 04's migration does not exist yet, so 04 carries them.
- [x] Live. With two users and the MCP fixture, share a sourced chat with an entitled teammate and read it. Try a non-entitled teammate and see the owner message. Edit the policy to remove the entitled teammate's grant and see the next read denied. Record a screenshot or video for operator review.
- [x] Perf. Measure p95 of a 100-message snapshot read against the parent with the same fixture. Fail above 5 ms added server-side.
