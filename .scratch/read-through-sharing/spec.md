# Read-through sharing

Share a chat or an app that read approved sources, and it opens only for a person who can read those sources directly. A teammate who can read them sees the work. A teammate who cannot sees that they have no access, without a source name. The owner can also let a named teammate read a running app, and later operate it, under the same check.

Cloudflare OS has this rule for shared apps. The decisions are in [ADR 0017](../../docs/adr/0017-share-sourced-work-with-readers-of-its-sources.md) and [ADR 0018](../../docs/adr/0018-let-a-teammate-use-a-live-app.md), both accepted on 2026-11-29. Read both before any ticket. ADR 0017 holds the ledger and the check. ADR 0018 holds the live app share and its levels, **owner**, **reader**, and **user**.

## What to build, in landing order

| PR | Delivers | Waits for | Main files |
|---|---|---|---|
| [01](issues/01-record-what-each-chat-and-app-was-built-from.md) | Each chat, app, and seeded resource records the sources it was built from. Sharing behavior does not change. | Nothing | `packages/kernel/src/migrations.ts`, `chat-sources.ts`, `chat-store.ts`, `app-drafts.ts`, `store.ts`, `chat-shares.ts`, `blueprints.ts`, `app-access.ts`, `shell-http.ts`, a new ledger module |
| [02](issues/02-hide-sourced-action-arguments-from-people-who-cannot-read-the-sources.md) | Hide the arguments of a sourced App's actions from people who cannot read its sources | 01 | `store.ts`, `server.ts`, `shell-http.ts` |
| [03](issues/03-share-a-sourced-chat-snapshot.md) | Share a sourced chat snapshot with a teammate who can read its sources | 01 | `recipient-grants.ts`, `chat-shares.ts`, `store.ts`, `server.ts`, `shell-http.ts`, `chat-sharing.tsx` |
| [04](issues/04-let-a-teammate-read-a-live-app-from-the-shell.md) | Let a teammate read a live app from the Shell, at the `reader` level, where `dispatch` refuses every write | 01 and 02 | `app-access.ts`, `recipient-grants.ts`, `server.ts`, `kernel.ts`, `store.ts`, `shell-http.ts`, `apps.tsx`, `main.tsx` |
| [05](issues/05-use-a-shared-app-at-its-published-address.md) | Use a shared app at its published address, at the `reader` level | 04 | `app-gateway.ts`, `app-access.ts` |
| [06](issues/06-let-a-teammate-operate-a-shared-app.md) | Let a teammate operate a shared app, at the `user` level on both surfaces | 05 | `app-access.ts`, `recipient-grants.ts`, `store.ts`, `server.ts`, `kernel.ts`, `app-gateway.ts`, `shell-http.ts`, `apps.tsx` |

Start 01 from `main`. Both ADRs are accepted. After 01, start 02 and 03. Start 04 after 01 and 02, without waiting for 03. Start 05 after 04, and 06 after 05. Branch from updated `main` at each step. 03 and 04 both touch `recipient-grants.ts` and register a migration on `recipient_grant`, so the second to land may need a clean rebase. The second to land owns the upgrade tests for both landing orders, through the real `migrate`, with a snapshot that holds a non-empty requirement set and an installed Blueprint whose foreign key stays valid. 03 landed first in implementation order, so 04 carries them.

ADR 0018 is ordered after the ledger and the snapshot work on purpose. 06 is built last because the `user` level is the one that lets a teammate write. Drop 06 and the other tickets stand, with the `reader` level only.

Tickets 04 and 06 are also blocked by live-apps tickets 01 (invocation ids) and 02 (per-App writer gate, `read_only_caller`) from ADR 0020 on branch `t3/convex-backend-multiplayer-flows`. Those tickets supply the invocation tie that the reader level needs.

Every PR is checked through a user flow. The operator reviews the screenshot or recording before it merges. Put the unit results, the live proof, and the performance comparison in the PR. Check the dependency boxes against merged work, not open PRs.

## How the check works

A **data requirement** is one row in a ledger. It says that a chat, an App, or a resource holds content derived from a source. The set only grows. The **effective requirements** of an App are its own plus the requirements of every resource it holds or held a grant to with at least one read method, revoked grants included. A resource carries its own rows plus the effective requirements of every App that holds or held a grant to it with at least one write method, so source data copied into a clean resource stays sourced. The kernel computes both at read time and stores nothing new. [ADR 0017](../../docs/adr/0017-share-sourced-work-with-readers-of-its-sources.md) defines the row, the kinds, and the check.

| Where it opens | Where the check runs | When |
|---|---|---|
| Chat snapshot | `RecipientGrants.read`, against the requirement set stored in the grant at issue time | Every read |
| Share preview and issue | The same function, against the recipient the owner names | At issue |
| Action arguments and decisions | `store.ts`, against the effective requirements of the action's App | Every list and every decision |
| Live app in the Shell | `AppAccess.decide`, against the effective requirements now | Every request, and again before the result is serialized |
| Live app at its published address | `AppAccess.decide`, inside the App Gateway | Every request, again before the result is serialized, and when an open session meets a changed share or ledger |

The owner is never checked against their own work.

## Live state and other backends

This plan decides who may see and operate an App. It does not design how App state syncs. The Convex thread, on the branch `t3/convex-backend-multiplayer-flows`, designs live refresh and multiplayer. Three rules bind any backend that serves App state.

- Any backend that holds App state is a resource and carries the App's effective requirements. That covers SQLite `kv` and `sqlite` today, and Convex if its ADR lands.
- A sync or subscription channel is another surface. It calls `AppAccess.decide` and rechecks the share, the level, and the requirements before each pushed update.
- A revoke, a level change, or a requirement change ends the subscription.

## Rules for every ticket

- Deny by default. An omitted requirement, an unknown `kind`, and an unreadable source are all denials.
- Never name a source to a person who may not read it. Use the exact messages in [ADR 0017](../../docs/adr/0017-share-sourced-work-with-readers-of-its-sources.md). The owner's preview may list the labels of the sources the chat read, because the owner can already see them.
- Check on the server on every read and every request. Do not cache a result across requests. A stale client that offers a button gets the same refusal.
- Audit a denial with the opaque requirement reference, which is the sha256 of the requirement row. Never write a source id, a label, an excerpt, a source row, or a credential to the audit log, an error, or a log line. A denied recipient sees no App title, chat title, or source name in a listing or an error, and every ticket tests that.
- Never remove a requirement. Clearing a selection, deleting a source, or removing a source from the policy leaves the requirement in place.
- Decide an App only from its effective requirements. Use the one function that computes them.
- Enforce the level of an App share in `dispatch`, not in the renderer. A reader's invocation refuses every write method of every capability, whatever the App code does. The renderer hides write controls for a reader, and that is display only.
- Recheck authorization after the App answers and before the result is serialized, on every transport that serves a recipient. A request that lapsed while it ran returns the denial.
- Add a migration by appending an entry to the `migrations` array in `packages/kernel/src/migrations.ts`. Do not edit an earlier entry.
- A change to the kernel needs a unit test that fails without the change. A test that asserts a refusal needs a control, the same probe succeeding for a person who passes the check.
- Interface text is Spanish. Names of features and components are English. Take the denial messages from the ADRs word for word.
- UI work in the Shell goes to the main thread when it runs Fable. Otherwise it goes to an Opus subagent, never to Sol, Sonnet, or Grok. Use the Precise primitives in `packages/shell/src/ui/` where they exist.
- The Shell shows state and sends requests. It decides nothing about access.

## Verification

- **Unit.** `pnpm check` on a Linux host. A migration that touches `recipient_grant` carries upgrade tests with existing snapshots and installed Blueprints. One test file runs with `node --test packages/kernel/src/<file>.test.ts`. Use two users through `app.signIn` as `packages/kernel/src/organization.test.ts` does, and the MCP fixture pattern in `packages/kernel/src/chat-sources.test.ts`.
- **Live.** Use `$control-ui` against a running Shell with the test issuer, the deterministic model endpoint, and the MCP fixture. Use an owner, an entitled teammate, and a non-entitled teammate. Capture success and a meaningful denial, not fixture credentials or user data.
- **Perf.** Measure the parent before the change on the same machine. Use the same fixture data, warm-up, and 30 measured requests for each p95 comparison. When a route is new, record the named control from the ticket and report the route separately. Budgets are targets, not measured results.

## Not in this feature

- A verifier that the connector answers, for sources with user-delegated credentials such as MCP OAuth. The `kind` registry is its extension point.
- Designing how App state syncs and refreshes live. The Convex thread owns that, as the section below says.
- Resharing by a recipient, share links, cross-org sharing, and anonymous viewers.
- Sharing a sourced App as a Blueprint. A Blueprint stays source-free.
- Narrowing the requirements of an App to the sources it uses.
- A recipient sign-in path for an App whose access policy names an alternate OIDC provider. Such an App is ineligible for recipient access in this plan.
- Cloudflare OS `containsRestrictedData`, `ownerInvitesOnly`, the build level, the admin inspect exception, and connector-reported subresources.
- A change to the model egress gate for sourced history.
