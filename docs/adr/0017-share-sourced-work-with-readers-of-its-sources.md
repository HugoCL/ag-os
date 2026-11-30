# 0017. Share sourced work only with people who can read its sources

Status. Proposed in the [read-through sharing feature](../../.scratch/read-through-sharing/spec.md).

## Context

Today a chat that read an [Approved MCP source](../../GLOSSARY.md) is private for good. `chat.externally_sourced` is set to 1 and nothing resets it. A draft that carries a `source_seed` makes its App private the same way. The chat share preview and the Blueprint preview both answer `private`, and a non-sourced draft confirmed on a sourced chat answers `source_restricted`. [ADR 0013](0013-shell-transport-and-agent-authority.md) left the door open for a recipient check that proves access to the underlying data. This record builds that check.

Cloudflare OS has the same rule. The kernel records which resources an agent and an app read. The other person can open a shared app only if they can read the same things directly. See `docs/cloudflare-os.md`. The kernel decides who and when. The source decides access. The answer is an allow-list, so an omission is a denial, and a denial names nothing.

ag-os copies the invariant, the recording at read time in the same transaction as the audit commit, the split between kernel and source, the allow-list answer, and the denial messages that name nothing. It changes two things. Cloudflare OS exempts a static snapshot from the check. ag-os checks snapshots too, because in a closed environment a snapshot holds excerpts of source data. Cloudflare OS checks lazily when the app opens. ag-os checks on every read and every request, which the App Gateway already does for ownership.

ag-os does not copy `containsRestrictedData`, `ownerInvitesOnly`, share links, the build level, the admin inspect exception, or connector-reported subresources.

## Decision

1. A **data requirement** records that a chat or an App holds content derived from a source. One ledger table holds them.

	```sql
	data_requirement(
	  org_id, subject_kind TEXT CHECK IN ('chat', 'app'), subject_id,
	  kind TEXT, source_id, source_key, label, recorded_at
	)
	-- primary key (org_id, subject_kind, subject_id, kind, source_id, source_key)
	```

	- `kind` is a registry. This plan has two kinds. `mcp_source` names a `(source_id, source_key)`. `unverifiable` is a sentinel that no person satisfies.
	- The kernel writes a chat's requirement in the same transaction as `ChatStore.recordSource`. It writes an App's requirements in the same transaction as App creation from a draft. The App copies every requirement of the draft's chat at confirm time. This is conservative, because the draft was produced in that context.
	- The set only grows. Clearing a selection, deleting a source, or removing a source from the policy never removes a requirement. A requirement whose source left the policy is unsatisfiable, so only the owner keeps access.
2. The identity of an `mcp_source` requirement is `(source_id, source_key)`, as `authorizeReferences` already matches. Two policy entries with the same endpoint and method but different ids stay distinct. An operator who changes the endpoint or method of an id changes its key, which makes old requirements unsatisfiable. That fails closed. An operator who repoints the credential variable of an id asserts that it is the same dataset. That is the operator's responsibility.
3. The check is a pure function, `verifyRequirements(recipient, requirements, policySnapshot) -> boolean`. An `mcp_source` requirement passes when the current policy has an enabled source with that id and key, its credential is present, and it has a grant to the recipient's org and user for a workspace that the recipient owns. `unverifiable` and any unknown kind fail. The owner of the subject is never checked against their own work.
4. A policy grant is a valid proof of access only because one server credential serves every granted user of that source, as the [chat-shell spec](../../.scratch/chat-shell/spec.md#mcp-and-apps) already requires. A source with user-delegated credentials (MCP OAuth) needs a verifier that the connector answers, like Cloudflare OS `verifyObserverAccess(observers, subresources)`, which returns an allow-list. That verifier is the extension point of the `kind` registry. This plan does not build it.
5. Each way of reading shared work has one enforcement point. `RecipientGrants` stores the requirement set of an immutable payload, such as a chat snapshot, in the `recipient_grant` row at issue time. It checks that set inside `RecipientGrants.read`, so no caller can skip it. Each read checks against the current policy. Nothing is cached across requests.
6. Disclosure follows the allow-list rule.
	- The owner's share preview lists the labels of the sources that the chat read. The owner can already see them.
	- When the recipient fails the check, the owner sees "Esta persona no puede leer todas las fuentes de este chat" and the issue is refused. No source is named.
	- A recipient whose access lapsed sees "No tienes acceso a las fuentes de este contenido". No source is named.
	- The audit log records a denial with the requirement keys. It never records excerpts or credentials.
7. A backfill migration makes the change safe for existing data, and it fails closed.
	- It writes `mcp_source` requirements for every chat from its `chat_source_result` rows. It writes them for every App created from a draft from that draft's chat requirements and its `source_seed`.
	- A chat with `externally_sourced = 1` and no usable result row gets an `unverifiable` requirement. An App whose `source_seed` does not parse gets `unverifiable`.
	- After the backfill, every reader of `externally_sourced` and of `shell_app_spec.sourced` reads the ledger instead. The old column and the view column are removed in the same wave, so callers migrate and the legacy path is deleted together. A test fails without the sentinel.
8. Observations stay what they are, which is guest reads of kernel resources by a process. Sharing checks read data requirements, not observations. The `observation` row note in `docs/architecture.md` changes to say so.
9. Three things do not change. The model egress gate for sourced history stays. A Blueprint carries no source data. A sourced App's seed lives in its own state.

## Supersedes

- In [ADR 0013](0013-shell-transport-and-agent-authority.md), the bullet "Treat source-derived work as private until a recipient check can prove access to the underlying data." This record is that check.
- In the [Chat Shell spec](../../.scratch/chat-shell/spec.md), the sentence "Keep MCP-sourced chats and derived apps private in this milestone."
- In the same spec, the phrase "recipient source ACL verification" in the list of what the milestone does not include.

## Alternatives rejected

- **Exempt static snapshots from the check, as Cloudflare OS does.** A closed environment has no cheaper place to hold the line. A snapshot keeps source excerpts for as long as the grant lives, so a person who cannot read the source could read its data through the snapshot.
- **Cache the check, or run it only when the work opens.** A policy edit that removes a user's grant would not take effect until the cache expired or the person reopened the work. The App Gateway already rechecks ownership on every request, and a lookup in the policy snapshot is cheap. The perf budgets in the tickets bound the cost.

## Consequences

- The kernel gains one table, one pure function, and one backfill. Sourced chats and Apps are still refused for sharing when ticket 01 lands. Tickets 02 to 04 then open them to entitled readers.
- A policy edit takes effect on the next read. An operator who removes a grant ends access for every recipient who relied on it, and the recipient sees the lapse message.
- Soundness rests on the shared server credential. A source with user-delegated credentials stays unshareable until a connector verifier exists. A requirement of an unknown kind fails, so a future kind cannot widen access by accident.
- An App that copied the requirements of a chat that read more sources than the App needs is stricter than it must be. That is the conservative choice, and a later record can narrow it.
- The audit log gains denial events that name requirement keys. Tests need two users and the MCP fixture from `packages/kernel/src/chat-sources.test.ts`.
