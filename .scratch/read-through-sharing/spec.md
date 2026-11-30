# Read-through sharing

Share a chat or an app that read approved sources, and it opens only for a person who can read those sources directly. A teammate who can read them sees the work. A teammate who cannot sees that they have no access, without a source name. The owner can also let a named teammate use a running app, under the same check.

Cloudflare OS has this rule for shared apps. The decisions are in [ADR 0017](../../docs/adr/0017-share-sourced-work-with-readers-of-its-sources.md) and [ADR 0018](../../docs/adr/0018-let-a-teammate-use-a-live-app.md). Read both before any ticket. ADR 0017 holds the ledger and the check. ADR 0018 is a product call and holds the live app share.

## What to build, in landing order

| PR | Delivers | Waits for | Main files |
|---|---|---|---|
| [01](issues/01-record-what-each-chat-and-app-was-built-from.md) | Each chat and app records the sources it was built from. Sharing behavior does not change. | ADR 0017 accepted | `packages/kernel/src/migrations.ts`, `chat-store.ts`, `app-drafts.ts`, `chat-shares.ts`, `blueprints.ts`, a new ledger module |
| [02](issues/02-share-a-sourced-chat-snapshot.md) | Share a sourced chat snapshot with a teammate who can read its sources | 01 | `recipient-grants.ts`, `chat-shares.ts`, `shell-http.ts`, `chat-sharing.tsx` |
| [03](issues/03-use-a-teammates-app-from-the-shell.md) | Use a teammate's app from the Shell | 01 and ADR 0018 accepted | `app-access.ts`, `recipient-grants.ts`, `shell-http.ts`, `apps.tsx`, `main.tsx` |
| [04](issues/04-use-a-shared-app-at-its-published-address.md) | Use a shared app at its published address | 03 | `app-gateway.ts`, `app-access.ts` |

Start 01 from `main` once ADR 0017 is accepted. After 01, start 02. Start 03 after 01 and after ADR 0018 is accepted, without waiting for 02. Start 04 after 03. Branch from updated `main` at each step. 02 and 03 both touch `recipient-grants.ts` and register a migration, so the second to land may need a clean rebase.

ADR 0018 is ordered after the ledger and the snapshot work on purpose. If it is rejected, drop 03 and 04. 01 and 02 stand alone.

Every PR is checked through a user flow. The operator reviews the screenshot or recording before it merges. Put the unit results, the live proof, and the performance comparison in the PR. Check the dependency boxes against merged work, not open PRs.

## How the check works

A **data requirement** is one row in a ledger. It says that a chat or an App holds content derived from a source. The set only grows. [ADR 0017](../../docs/adr/0017-share-sourced-work-with-readers-of-its-sources.md) defines the row, the kinds, and the check.

| Where it opens | Where the check runs | When |
|---|---|---|
| Chat snapshot | `RecipientGrants.read`, against the requirement set stored in the grant at issue time | Every read |
| Share preview and issue | The same function, against the recipient the owner names | At issue |
| Live app in the Shell | `AppAccess.decide`, against the App's ledger now | Every request |
| Live app at its published address | `AppAccess.decide`, inside the App Gateway | Every request, and when an open session meets a changed share or ledger |

The owner is never checked against their own work.

## Rules for every ticket

- Deny by default. An omitted requirement, an unknown `kind`, and an unreadable source are all denials.
- Never name a source to a person who may not read it. Use the exact messages in [ADR 0017](../../docs/adr/0017-share-sourced-work-with-readers-of-its-sources.md). The owner's preview may list the labels of the sources the chat read, because the owner can already see them.
- Check on the server on every read and every request. Do not cache a result across requests. A stale client that offers a button gets the same refusal.
- Audit a denial with the requirement keys. Never write an excerpt, a source row, or a credential to the audit log, an error, or a log line.
- Never remove a requirement. Clearing a selection, deleting a source, or removing a source from the policy leaves the requirement in place.
- Add a migration by appending an entry to the `migrations` array in `packages/kernel/src/migrations.ts`. Do not edit an earlier entry.
- A change to the kernel needs a unit test that fails without the change. A test that asserts a refusal needs a control, the same probe succeeding for a person who passes the check.
- Interface text is Spanish. Names of features and components are English. Take the denial messages from the ADRs word for word.
- UI work in the Shell goes to the main thread when it runs Fable. Otherwise it goes to an Opus subagent, never to Sol, Sonnet, or Grok. Use the Precise primitives in `packages/shell/src/ui/` where they exist.
- The Shell shows state and sends requests. It decides nothing about access.

## Verification

- **Unit.** `pnpm check` on a Linux host. One test file runs with `node --test packages/kernel/src/<file>.test.ts`. Use two users through `app.signIn` as `packages/kernel/src/organization.test.ts` does, and the MCP fixture pattern in `packages/kernel/src/chat-sources.test.ts`.
- **Live.** Use `$control-ui` against a running Shell with the test issuer, the deterministic model endpoint, and the MCP fixture. Use an owner, an entitled teammate, and a non-entitled teammate. Capture success and a meaningful denial, not fixture credentials or user data.
- **Perf.** Measure the parent before the change on the same machine. Use the same fixture data, warm-up, and 30 measured requests for each p95 comparison. When a route is new, record the named control from the ticket and report the route separately. Budgets are targets, not measured results.

## Not in this feature

- A verifier that the connector answers, for sources with user-delegated credentials such as MCP OAuth. The `kind` registry is its extension point.
- A read-only live level for an app share.
- Resharing by a recipient, share links, cross-org sharing, and anonymous viewers.
- Sharing a sourced App as a Blueprint. A Blueprint stays source-free.
- Narrowing the requirements of an App to the sources it uses.
- Cloudflare OS `containsRestrictedData`, `ownerInvitesOnly`, the build level, the admin inspect exception, and connector-reported subresources.
- A change to the model egress gate for sourced history.
