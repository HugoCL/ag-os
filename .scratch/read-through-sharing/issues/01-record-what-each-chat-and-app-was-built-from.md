# 01: Record what each chat and app was built from

**What to build:** The kernel records, for every chat, App, and seeded resource, which approved sources its content came from. Nothing changes for a person yet. Sourced chats and Apps stay unshareable, and the old flags that said so are gone.

**Blocked by:** None. [ADR 0017](../../../docs/adr/0017-share-sourced-work-with-readers-of-its-sources.md) is accepted.

**Status:** ready-for-agent

**Tracker:** https://github.com/HugoCL/ag-os/issues/44

- [ ] Confirm prerequisites are on `main`.
- [ ] Limit edits to the kernel. That covers `packages/kernel/src/migrations.ts`, a new module for the ledger, the effective requirements, and `verifyRequirements`, `chat-sources.ts`, `chat-store.ts`, `app-drafts.ts`, `chat-shares.ts`, `blueprints.ts`, `app-access.ts`, `store.ts`, and `shell-http.ts`. Do not change the Shell. HTTP responses keep their current field names, now derived from the ledger.
- [ ] Add the `data_requirement` table as [ADR 0017](../../../docs/adr/0017-share-sourced-work-with-readers-of-its-sources.md) defines it. It has the subject kinds `chat`, `app`, and `resource`, the `credential_ref` column, its uniqueness key, and the `mcp_source` and `unverifiable` kinds.
- [ ] `ChatStore.recordSource` writes the requirement, with the `credentialEnv` name of the policy entry as `credential_ref`, in the same transaction as the source result. Creating an App from a draft copies every requirement of the draft's chat in the same transaction as the App. Seeding a resource from source rows in `provisionChecklist` writes the requirements on the resource in the same transaction. Nothing removes a requirement.
- [ ] One function returns the effective requirements of an App. They are the App's own requirements plus those of every resource it holds or held a grant to with at least one read method. A revoked grant still counts. Every App decision uses this function. Write the rule once. Unit: revoking the grant to a seeded resource leaves the App's effective requirements unchanged.
- [ ] `verifyRequirements(recipient, requirements, policySnapshot)` is a pure function. An `mcp_source` requirement passes only when the current entry has the same id, the same key, and a `credentialEnv` equal to `credential_ref`, the source is enabled, its credential is present, and it has a grant to the recipient's org and user for a workspace the recipient owns. A NULL `credential_ref`, `unverifiable`, and an unknown kind fail. Export the predicates `granted`, `enabled`, and `key` from `chat-sources.ts` and reuse them. Do not reimplement them.
- [ ] A backfill migration writes requirements for every existing chat from its `chat_source_result` rows, and for every App created from a draft from that draft's chat requirements and its `source_seed`. Backfilled `mcp_source` rows have a NULL `credential_ref`. A chat with `externally_sourced = 1` and no usable result row gets an `unverifiable` requirement. Every non-null `source_seed` proves that its App is sourced. When the seed does not carry a usable `sourceId` and `sourceKey`, the App gets `unverifiable`. That holds when the draft's chat was deleted, and when the chat's ledger has other valid rows.
- [ ] Every legacy reader reads the ledger. The list is below. Access decisions move to the ledger. `source_seed` stays, because it is the validated row selection for preview and confirmation. Delete only the `externally_sourced` column and the `shell_app_spec.sourced` view column, in the same migration wave. The tests that set the column directly write a ledger row instead.
  - `app-drafts.ts` has the draft creation predicate, confirm, and both App metadata lookups.
  - `shell-http.ts` has the reply-time draft-port gate, the chat detail response, and the share and Blueprint routes.
  - `app-access.ts` has the publication gate.
  - `chat-store.ts` has the model-history gate.
  - `blueprints.ts` has the preview.
  - `chat-shares.ts` has the share preview.
- [ ] Keep the existing boundaries. Snapshots are immutable and have no model-turn route. The Blueprint preview and issue are owner-scoped. The model-history gate stays a separate check in `beginTurn`.
- [ ] Sharing behavior does not change. A chat share preview and a Blueprint preview of sourced work still answer `private`. A non-sourced draft confirmed on a sourced chat still answers `source_restricted`. Publishing a sourced App is still refused.
- [ ] Unit. Cover the behavior above and run `pnpm check`. A backfilled chat with the flag and no result rows stays unshareable, and the test fails without the sentinel. A new source read writes its requirement in the same transaction. A table test of `verifyRequirements` covers a passing case and one failing case for each condition, including a different `credential_ref`, a NULL `credential_ref`, an unknown kind, and `unverifiable`, with a control that passes. Tests cover draft creation and publication alongside the previews. A resource seeded from source rows carries requirements, and an App that holds a live grant to it has them in its effective set. An upgrade test covers a confirmed App whose chat was deleted, which stays unshareable.
- [ ] Live. Through the Shell, read an approved source in a chat and see the private refusal on **Compartir**. Create an app from source rows and see the same refusal on its Blueprint share. Record a screenshot or video for operator review.
- [ ] Perf. Measure p95 of the chat share preview on the parent and on this change with the same fixture. Fail above a 20% regression.
