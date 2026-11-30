# Live apps and flows

Open an App with a teammate and you both see each change as it happens, with the names of the people who have it open. Chain Apps with a flow. The kernel runs App methods when the owner asks, on a schedule, or when an App changes. It waits for the owner where a person must decide, and it keeps a history of each run. A teammate who only reads never changes the App, whatever its code does. Every refresh and every flow step passes the same access checks as a request.

The decision is in [ADR 0020](../../docs/adr/0020-live-apps-and-flows-in-the-kernel.md). It builds on [ADR 0017](../../docs/adr/0017-share-sourced-work-with-readers-of-its-sources.md) and [ADR 0018](../../docs/adr/0018-let-a-teammate-use-a-live-app.md) and on the [read-through sharing tickets](../read-through-sharing/spec.md). The prototype in [`spikes/live-state/`](../../spikes/live-state/README.md) measured how complete the read sets and write sets of `sqlite` are. Read its `README.md` before ticket 03.

## What to build, in landing order

| PR | Delivers | Waits for | Main files |
|---|---|---|---|
| [01](issues/01-attribute-each-capability-call-to-its-invocation.md) | Each capability call names its invocation, and its audit event names the person or the flow that caused it. | Nothing | `packages/protocol/src/guest.ts`, `runtime.ts`, `store-api.ts`, `packages/guest/src/shim.ts`, `packages/driver-isolate/src/protocol.ts`, `supervisor.js`, `relay.mjs`, `driver.ts`, `packages/driver-container/src/driver.ts`, `packages/kernel/src/kernel.ts`, `store.ts`, `migrations.ts`, `packages/conformance/src/hostile-suite.ts` |
| [02](issues/02-let-one-writer-at-a-time-change-an-app.md) | One writer at a time changes an App, views never write, and a reader's invocation cannot write | 01 | `packages/kernel/src/kernel.ts`, `store.ts`, `migrations.ts`, `limits.ts`, `policy.ts`, `server.ts`, `shell-http.ts`, `app-gateway.ts` |
| [03](issues/03-record-what-each-call-read-and-changed.md) | Each write records its write set, and each invocation keeps its read set | 01, and `spikes/live-state/` on `main` | `packages/kernel/src/store.ts`, `resources.ts`, `sqlite.ts`, `sqlite-worker.js`, `kernel.ts`, `migrations.ts`, a new `change-sets.ts` |
| [04](issues/04-refresh-an-open-app-in-the-shell.md) | An App open in the Shell refreshes when its state changes | 02, 03 | a new `packages/kernel/src/live-hub.ts`, `shell-http.ts`, `app-access.ts`, `kernel.ts`, `store.ts`, `server.ts`, `packages/shell/src/apps.tsx` |
| [06](issues/06-refresh-a-published-app.md) | A published App refreshes at its own address | 04 | `packages/kernel/src/app-gateway.ts`, `live-hub.ts`, `server.ts` |
| [07](issues/07-run-a-flow-by-hand.md) | The owner runs a flow by hand from `agos` | 02, and read-through sharing 01 | `packages/kernel/src/migrations.ts`, a new `flows.ts` and `flow-spec.ts`, `kernel.ts`, `store.ts`, `server.ts`, `packages/protocol/src/store-api.ts`, `packages/cli/src/agos.ts`, the requirements module of read-through sharing 01 |
| [08](issues/08-start-a-flow-on-a-schedule-or-a-change.md) | A flow starts on a schedule or when an App changes | 03, 07 | `flows.ts`, `flow-spec.ts`, `change-sets.ts`, `migrations.ts`, `audit.ts`, `store.ts`, `server.ts` |
| [09](issues/09-branch-wait-and-ask-for-approval-in-a-flow.md) | A flow branches, waits, and asks the owner for approval | 07, 08 | `flows.ts`, `flow-spec.ts`, `migrations.ts`, `server.ts`, `store-api.ts`, `agos.ts` |
| [10](issues/10-build-a-flow-on-a-canvas-in-the-shell.md) | The owner builds a flow on a canvas in the Shell and reads its run history | 08, 09 | a new `packages/shell/src/flows.tsx`, `main.tsx`, `packages/shell/src/ui/`, `shell-http.ts` |
| [05](issues/05-see-who-else-has-an-app-open.md) | See who else has an App open, in the Shell and on the App Gateway. Optional. | 04, 06, and read-through sharing 04 | `live-hub.ts`, `shell-http.ts`, `app-gateway.ts`, `apps.tsx`, `oidc.ts`, `identity-store.ts`, `migrations.ts`, `test-issuer.ts`, `identity-api.ts` |
| [11](issues/11-let-the-agent-propose-a-flow.md) | The agent proposes a flow that the owner confirms. A follow-up outside the first release. | 07, 10 | `packages/agent/src/reply.ts`, a new `packages/agent/src/flow-spec.ts`, `shell-http.ts`, `flows.ts`, `migrations.ts`, `flows.tsx`, `packages/shell/src/main.tsx`, the requirements module of read-through sharing 01 |

Start 01 from `main`. After 01, start 02 and 03. Start 04 after 02 and 03, and 06 after 04. Start 07 after 02 and after read-through sharing 01 is on `main`, because a flow must carry data requirements between Apps. Start 08 after 07, 09 after 08, and 10 after 09. Branch from updated `main` at each step.

05 is optional and lands last. Start 05 after 06 and after read-through sharing 04 is on `main`, because presence means nothing until a second person can open an App. 11 is a follow-up outside the first release. Start it after 10. The maintainer can drop 05 or 11 without touching the other tickets.

01 and 02 land before read-through sharing 04 and 06. Those tickets enforce the `reader` level with the invocation context of 01 and the refusal code `read_only_caller` of 02, from the Shell and from the App Gateway. If one of them lands first, rebase 01 and 02 onto its tie between a call and its invocation and keep one mechanism.

Ticket 04 exposes one `LiveHub` function that ends the live views of an App, or of one user. Whichever of read-through sharing 04, 05, 06 or ticket 04 of this feature lands second calls it for its end causes. Until then the check before each push and the 60 second recheck still stop delivery.

No API updates an App's Bundle today. `store.ts` only creates Apps. Tests that change a Bundle wait for that API, and each ticket that names one marks the test as waiting.

Tickets 04, 05, 06, and 10 change what a person sees. The operator reviews a screenshot or a recording before each one merges.

## How a change reaches a browser

| Step | Where | What happens |
|---|---|---|
| A write commits | `dispatch` | The audit event of the write holds its write set. The change sequences of the App and of each `kv` resource that it touched move in the same transaction. |
| The write meets an open view | `LiveHub` | The read set of the live view's last render meets the write set. The live view is marked stale. |
| The window closes | `LiveHub` | After 100 ms, the kernel checks that the live view's session is still active and runs `AppAccess.decide` again for that person. |
| The kernel pushes | Server-sent events | `stale`, with no sequence and no App data. A denied person's live view ends instead. |
| The browser reloads | The normal view route | The route runs its own decision and its own in-flight recheck. |

## Rules for every ticket

- Deny by default. A call that names no invocation, or an invocation that is not in flight, is a protocol violation.
- A view route never writes. Writes go only through explicit operations.
- A push carries no App data and no sequence. It carries `stale` or presence. Anything else goes through the normal routes and their checks.
- Check the session and run the access decision before every push. End the live view on a revoke, a share end, a level change, a requirement change, an unpublish, a publish in the Shell only, or the end of its session, without waiting for a write.
- Never write a `kv` key or a table name in clear to the audit log, an error, or a log line. Use the keyed hash of ADR 0020. A `kv` key hash is scoped by org and resource, and a table hash by org and App.
- A flow has no code node, no HTTP node, and no expression language. Custom logic goes in an App method.
- The kernel never applies a flow step twice on its own. A step whose outcome is unknown waits for the owner.
- Decide an App's data requirements with the one function of read-through sharing 01. It already follows write grants. Flow links extend it, and nothing else computes them.
- Add a migration by appending an entry to the `migrations` array in `packages/kernel/src/migrations.ts`. Do not edit an earlier entry.
- A change to the kernel, a driver, the guest protocol, or a resource type needs a conformance row or a unit test that fails without the change. A row or a test that asserts a block needs a control, which is the same probe working when the block does not apply.
- Interface text is Spanish. Names of features and components are English.
- UI work in the Shell goes to the main thread when it runs Fable. Otherwise it goes to an Opus subagent, never to Sol, Sonnet, or Grok. Use the Precise primitives in `packages/shell/src/ui/` where they exist.
- The Shell shows state and sends requests. It decides nothing about access.

## Verification

- **Unit.** `pnpm check` on a Linux host. App `sqlite` state and its tests need Linux, because the SQL workers apply their data limit with `ulimit -d`. The isolate driver copies the host's `workerd` binary into a Linux image, so it needs a Linux host of the same architecture. On macOS, `pnpm lint`, `pnpm typecheck`, and `pnpm skills:check` run without those paths. One test file runs with `node --test packages/kernel/src/<file>.test.ts`.
- **Conformance.** Run the guest protocol rows on both drivers. A row that `isolate` cannot probe is `UNPROVEN` with its reason, as in the table in `docs/architecture.md`, and a unit test in `packages/driver-isolate/src/driver.test.ts` covers it.
- **Live.** Drive the kernel through `agos` with `$control-cli`, and the Shell with `$control-ui` against a running Shell with the test issuer and the deterministic model endpoint. Use two users through the test issuer where a ticket needs a second person. Capture the result and a meaningful refusal.
- **Release.** After read-through sharing 06 and tickets 01, 02, 03, 04, 06, 07, and 08 of this feature are on `main`, run two checks with two distinct users through the test issuer.
	- Both edit one App and each sees the other's change. The owner downgrades one of them to `reader`, and that person's next write fails with `read_only_caller`.
	- Both edit a published test App that keeps its state in `sqlite`, at its published address, and each sees the other's change. The edit starts a change-triggered flow on that App. No such test App exists today, so ticket 06 adds one next to `gateway-app.js`, with an `init` method. The owner makes the first write, which runs `init`, before the second user's view is checked, because `init` never runs on a recipient's behalf.
- **Perf.** Measure the parent before the change on the same machine. Use the same fixture, warm-up, and 30 measured requests for each p95 comparison. Follow `$benchmark-checklist` before you report a number. Budgets are targets, not measured results.

## Not in this feature

- A Convex backend, or any other new store. See decision 1 of ADR 0020.
- Pushing App data, deltas, or query results to a browser.
- A push from the kernel to a guest.
- A code node, an HTTP node, an expression language, or a connector node in flows.
- Flows that cross workspaces, and flows run or edited by a recipient.
- Rows finer than a table for `sqlite` invalidation, and key prefixes for `kv` lists.
- More than one kernel machine.
