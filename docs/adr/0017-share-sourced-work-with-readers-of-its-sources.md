# 0017. Share sourced work only with people who can read its sources

Status. Accepted on 2026-11-29 by the maintainer. The [read-through sharing feature](../../.scratch/read-through-sharing/spec.md) plans the work.

## Context

Today a chat that read an [Approved MCP source](../../GLOSSARY.md) is private for good. `chat.externally_sourced` is set to 1 and nothing resets it. A draft that carries a `source_seed` makes its App private the same way. The chat share preview and the Blueprint preview both answer `private`, and a non-sourced draft confirmed on a sourced chat answers `source_restricted`. [ADR 0013](0013-shell-transport-and-agent-authority.md) left the door open for a recipient check that proves access to the underlying data. This record builds that check.

Cloudflare OS has the same rule. The kernel records which resources an agent and an app read. The other person can open a shared app only if they can read the same things directly. See `docs/cloudflare-os.md`. The kernel decides who and when. The source decides access. The answer is an allow-list, so an omission is a denial, and a denial names nothing.

ag-os copies the invariant, the recording at read time in the same transaction as the audit commit, the split between kernel and source, the allow-list answer, and the denial messages that name nothing. It changes two things. Cloudflare OS exempts a static snapshot from the check. ag-os checks snapshots too, because in a closed environment a snapshot holds excerpts of source data. Cloudflare OS checks lazily when the app opens. ag-os checks on every read and every request, which the App Gateway already does for ownership.

ag-os does not copy `containsRestrictedData`, `ownerInvitesOnly`, share links, the build level, the admin inspect exception, or connector-reported subresources.

## Decision

1. A **data requirement** records that a chat, an App, or a resource holds content derived from a source. One ledger table holds them.

	```sql
	data_requirement(
	  org_id, subject_kind TEXT CHECK IN ('chat', 'app', 'resource'), subject_id,
	  kind TEXT, source_id, source_key, credential_ref, label, recorded_at
	)
	-- unique per (org_id, subject_kind, subject_id, kind, source_id, source_key, credential_ref),
	-- where a NULL credential_ref counts as one value
	```

	- `kind` is a registry. This plan has two kinds. `mcp_source` names a `(source_id, source_key, credential_ref)`. `unverifiable` is a sentinel that no person satisfies.
	- The kernel writes a chat's requirement in the same transaction as `ChatStore.recordSource`. It writes an App's requirements in the same transaction as App creation from a draft. The App copies every requirement of the draft's chat at confirm time. This is conservative, because the draft was produced in that context.
	- Seeding a resource from source rows writes the same requirements on the resource, in the same transaction. `provisionChecklist` in `store.ts` seeds a `kv` resource this way, and the owner can grant that resource to another App with `createGrant`.
	- The set only grows. Clearing a selection, deleting a source, or removing a source from the policy never removes a requirement. A requirement whose source left the policy is unsatisfiable, so only the owner keeps access.
2. The **effective requirements** of an App and the **resource requirements** of a resource are defined by each other. Amended on 2026-11-29.
	- `effectiveRequirements(A)` is the App's own requirements plus `resourceRequirements(R)` for every resource R that A holds or held a grant to with at least one read method.
	- `resourceRequirements(R)` is the resource's own requirements plus `effectiveRequirements(B)` for every App B that holds or held a grant to R with at least one write method.
	- A method that the registry marks `write` is a write, and a method that the registry does not know is both a read and a write, so an unknown method fails closed both ways.
	- A write method that returns resource data, such as `kv.delete`, whose result says whether a key existed, carries a `discloses` flag in the registry and counts as a read too. Write authorization does not change.
	- A `sqlite` grant addresses the calling App's own database, so the walk never carries requirements from a `sqlite` resource to the Apps that hold a grant to it. An App that holds a read grant still takes the resource's own rows.
	- A revoked grant still counts, because the App may have copied what it read into its own state, or copied its own state into the resource.
	- The kernel computes both at read time, walking the grants with a visited set over `(kind, id)` so a cycle ends, and deduplicates by requirement identity. It stores nothing new.

	The amendment closes a gap. A sourced App B with a write-only grant to a resource R could copy source data into R. An App C that read R then looked source-free, because R had no rows of its own. Now C inherits B's requirements.

	`effectiveRequirements` stays the one entry point for an App, and `resourceRequirements` is exported for resources. `verifyRequirements` takes the set its caller passes. Every App decision path must pass `effectiveRequirements(...)`. Ticket 01 wires no caller. Ticket 02 wires the action routes, and tickets 04 and 05 wire the Shell route and the App Gateway. Ticket 03 checks chat snapshots against the snapshot's own set. Revoking a grant removes no row and changes no effective set.
3. The identity of an `mcp_source` requirement is `(source_id, source_key, credential_ref)`.
	- `source_id` and `source_key` are what `authorizeReferences` already matches. Two policy entries with the same endpoint and method but different ids stay distinct. An operator who changes the endpoint or method of an id changes its key.
	- `credential_ref` is the `credentialEnv` name of the policy entry at read time. An operator who repoints the variable of an id changes the reference.
	- Either change makes old requirements unsatisfiable. That fails closed.
	- The operator rule is that changing which dataset a credential reads needs a new source id. ag-os cannot detect a changed secret value behind the same variable.
4. The check is a pure function, `verifyRequirements(recipient, requirements, policySnapshot) -> boolean`. An `mcp_source` requirement passes when all of these hold.
	- The current policy has an entry with the same id, the same key, and a `credentialEnv` equal to `credential_ref`.
	- The source is enabled and its credential is present.
	- The recipient holds a grant, for the recipient's org and user, for a workspace that the recipient owns.

	The function reuses the predicates `granted`, `enabled`, and `key` of `chat-sources.ts`. It does not reimplement them. A NULL `credential_ref`, an `unverifiable` requirement, and any unknown kind fail. The owner of the subject is never checked against their own work.
5. A policy grant is a valid proof of access only because one server credential serves every granted user of that source, as the [chat-shell spec](../../.scratch/chat-shell/spec.md#mcp-and-apps) already requires. A source with user-delegated credentials (MCP OAuth) needs a verifier that the connector answers, like Cloudflare OS `verifyObserverAccess(observers, subresources)`, which returns an allow-list. That verifier is the extension point of the `kind` registry. This plan does not build it.
6. Each way of reading shared work has one enforcement point. `RecipientGrants` stores the requirement set of an immutable payload, such as a chat snapshot, in the `recipient_grant` row at issue time. It checks that set inside `RecipientGrants.read`, so no caller can skip it. Each read checks against the current policy. Nothing is cached across requests.
7. Action payloads are source-derived content. The checklist app writes its whole item list through `put`, a manual grant persists its arguments, and `listActions` shows them to an org admin.
	- An action whose App has effective requirements is listed with its arguments, and can be decided, only by a person who passes `verifyRequirements`. The owner always passes.
	- An org admin who fails the check sees the action without its arguments and cannot decide it.
	- This closes an existing gap. It is not only a sharing rule.
8. Disclosure follows the allow-list rule.
	- The owner's share preview lists the labels of the sources that the chat read. The owner can already see them.
	- When the recipient fails the check, the owner sees "Esta persona no puede leer todas las fuentes de este chat" and the issue is refused. No source is named.
	- A recipient whose access lapsed sees "No tienes acceso a las fuentes de este contenido". No source is named.
	- A denied recipient sees no App title, chat title, or source name in a listing or an error.
	- The audit log records a denial with an opaque requirement reference, the sha256 of the requirement row. It never records a source id, a label, an excerpt, or a credential.
9. A backfill migration makes the change safe for existing data, and it fails closed.
	- It writes `mcp_source` requirements for every chat from its `chat_source_result` rows. It writes them for every App created from a draft from that draft's chat requirements and its `source_seed`. Backfilled rows have a NULL `credential_ref`, so no recipient passes them. The owner keeps the labels.
	- A chat with `externally_sourced = 1` and no usable result row gets an `unverifiable` requirement.
	- Every non-null `app_draft.source_seed` is proof that its App is sourced. If the seed does not carry a usable `sourceId` and `sourceKey`, the App gets `unverifiable`. SQLite `json_valid` accepts `{}`, so the check reads the fields. The App gets it even when the draft's chat was deleted, because chat deletion cascades away `chat_source_result`. It gets it even when the chat's ledger holds other valid rows.
	- After the backfill, every access decision reads the ledger instead of `externally_sourced` and `shell_app_spec.sourced`. The old column and the view column are removed in the same wave, so callers migrate and the legacy path is deleted together. `source_seed` stays, because it is the validated row selection for preview and confirmation. A test fails without the sentinel.
10. Observations stay what they are, which is guest reads of kernel resources by a process. Sharing checks read data requirements, not observations. The `observation` row note in `docs/architecture.md` changes to say so.
11. Three things do not change. The model egress gate for sourced history stays. A Blueprint carries no source data. A sourced App's seed lives in its own state.

## Supersedes

- In [ADR 0013](0013-shell-transport-and-agent-authority.md), the bullet "Treat source-derived work as private until a recipient check can prove access to the underlying data." This record is that check.
- In the [Chat Shell spec](../../.scratch/chat-shell/spec.md), the sentence "Keep MCP-sourced chats and derived apps private in this milestone."
- In the same spec, the phrase "recipient source ACL verification" in the list of what the milestone does not include.

## Alternatives rejected

- **Exempt static snapshots from the check, as Cloudflare OS does.** A closed environment has no cheaper place to hold the line. A snapshot keeps source excerpts for as long as the grant lives, so a person who cannot read the source could read its data through the snapshot.
- **Cache the check, or run it only when the work opens.** A policy edit that removes a user's grant would not take effect until the cache expired or the person reopened the work. The App Gateway already rechecks ownership on every request, and a lookup in the policy snapshot is cheap. The perf budgets in the tickets bound the cost.

## Consequences

- Requirements flow along write grants as well as read grants. An App that reads a resource inherits the requirements of every App that writes it, through any chain of resources, so copying source data into a clean resource launders nothing.
- The kernel gains one table, one pure function, and one backfill. Sourced chats and Apps are still refused for sharing when ticket 01 lands. Ticket 02 closes the gap on action arguments. Tickets 03 to 05 then open sourced work to entitled readers.
- Work that was sourced before this change is never shareable. Its backfilled requirements have a NULL `credential_ref`, so no recipient passes them. The owner can read the source again in a new chat.
- A policy edit takes effect on the next read. An operator who removes a grant ends access for every recipient who relied on it, and the recipient sees the lapse message.
- Soundness rests on the shared server credential. A source with user-delegated credentials stays unshareable until a connector verifier exists. A requirement of an unknown kind fails, so a future kind cannot widen access by accident.
- An App that copied the requirements of a chat that read more sources than the App needs is stricter than it must be. That is the conservative choice, and a later record can narrow it.
- The audit log gains denial events that carry an opaque requirement reference. Tests need two users and the MCP fixture from `packages/kernel/src/chat-sources.test.ts`.
