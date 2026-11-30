# 01: Record what each chat and app was built from

**What to build:** The kernel records, for every chat and every App, which approved sources its content came from. Nothing changes for a person yet. Sourced chats and Apps stay unshareable, and the old flags that said so are gone.

**Blocked by:** [ADR 0017](../../../docs/adr/0017-share-sourced-work-with-readers-of-its-sources.md) accepted

**Status:** blocked

- [ ] Confirm prerequisites are on `main`.
- [ ] Limit edits to the kernel. That covers `packages/kernel/src/migrations.ts`, a new module for the ledger and `verifyRequirements`, `chat-store.ts`, `app-drafts.ts`, `chat-shares.ts`, `blueprints.ts`, `app-access.ts`, and `shell-http.ts`. Do not change the Shell. HTTP responses keep their current field names, now derived from the ledger.
- [ ] Add the `data_requirement` table as [ADR 0017](../../../docs/adr/0017-share-sourced-work-with-readers-of-its-sources.md) defines it, with its primary key and the `mcp_source` and `unverifiable` kinds.
- [ ] `ChatStore.recordSource` writes the requirement in the same transaction as the source result. Creating an App from a draft copies every requirement of the draft's chat in the same transaction as the App. Nothing removes a requirement.
- [ ] `verifyRequirements(recipient, requirements, policySnapshot)` is a pure function. An `mcp_source` requirement passes only when the current policy has an enabled source with that id and key, its credential is present, and it has a grant to the recipient's org and user for a workspace the recipient owns. `unverifiable` and an unknown kind fail.
- [ ] A backfill migration writes requirements for every existing chat from its `chat_source_result` rows, and for every App created from a draft from that draft's chat requirements and its `source_seed`. A chat with `externally_sourced = 1` and no usable result row gets an `unverifiable` requirement. An App whose `source_seed` does not parse gets `unverifiable`.
- [ ] Every reader of `chat.externally_sourced` and `shell_app_spec.sourced` reads the ledger. That covers the share preview, the Blueprint preview, the `source_restricted` check on draft confirmation, the model egress gate for sourced history, and the chat detail response. Delete the column and the view column in the same migration wave. The tests that set the column directly write a ledger row instead.
- [ ] Sharing behavior does not change. A chat share preview and a Blueprint preview of sourced work still answer `private`. A non-sourced draft confirmed on a sourced chat still answers `source_restricted`.
- [ ] Unit. Cover the behavior above and run `pnpm check`. A backfilled chat with the flag and no result rows stays unshareable, and the test fails without the sentinel. A new source read writes its requirement in the same transaction. A table test of `verifyRequirements` covers a passing case and one failing case for each condition, including an unknown kind and `unverifiable`, with a control that passes.
- [ ] Live. Through the Shell, read an approved source in a chat and see the private refusal on **Compartir**. Create an app from source rows and see the same refusal on its Blueprint share. Record a screenshot or video for operator review.
- [ ] Perf. Measure p95 of the chat share preview on the parent and on this change with the same fixture. Fail above a 20% regression.
