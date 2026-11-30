# 0020. Live apps and flows run in the kernel

Status. Accepted on 2026-11-30 by the maintainer, with presence that shows names and flows that only the owner manages in version 1. The [live apps feature](../../.scratch/live-apps/spec.md) plans the work.

## Context

The maintainer wants three things for Apps. Several people use one App's state at once. An open App refreshes when its state changes. A workspace can chain Apps into flows, as n8n does. The security model must not weaken. He suggested a self-hosted Convex backend for Apps that need these features and SQLite for simple Apps, and he asked for SQLite Apps to get them too.

The kernel cannot build any of the three today.

- A `call` frame carries no invocation id. See `Frame` in `packages/protocol/src/guest.ts` and `SupervisorFrame` in `packages/driver-isolate/src/protocol.ts`. When two `invoke` frames are in flight on one process, the kernel cannot tell which one caused a capability call. It cannot name the person or the flow that caused a write.
- [ADR 0018](0018-let-a-teammate-use-a-live-app.md) requires `dispatch` to refuse every write during a reader's invocation, and it leaves open how a call is tied to its invocation.
- Nothing records which state a call read or changed, so nothing can say that an open view is out of date.
- The Shell and the App Gateway answer requests. Neither pushes anything to a browser.
- Nothing runs an App method on a schedule or after another App changes.

Convex is a reactive backend with a sync protocol. It runs developer-pushed queries, mutations, and actions in its own V8 runtime, and actions can run in Node with `"use node"` ([runtimes](https://docs.convex.dev/functions/runtimes)). Actions can call third-party HTTP endpoints with `fetch` ([actions](https://docs.convex.dev/functions/actions)). A query records the index ranges it scanned as its read set. The sync worker reruns the query when a write overlaps that read set, and it pushes the new result over a WebSocket from the browser to the deployment ([how Convex works](https://stack.convex.dev/how-convex-works)).

## Decision

1. **No Convex backend now.**
	- A browser that talks to Convex directly bypasses `dispatch`, the audit log, and `AppAccess.decide`, the one access decision of ADR 0018. The browser connects to the deployment over a WebSocket ([how Convex works](https://stack.convex.dev/how-convex-works)), and Convex checks a JWT against its own `auth.config.ts` ([custom auth](https://docs.convex.dev/auth/advanced/custom-auth)).
	- Agent-written Convex functions would run in a third runtime. That runtime is outside both runtime drivers, the conformance suite, and the second boundary of [ADR 0005](0005-workerd-inside-a-second-boundary.md).
	- The evidence for running untrusted code there is missing. The pages cited here document no switch that turns off outbound network for the actions of a self-hosted deployment, and the [Convex security page](https://www.convex.dev/security) makes no claim about untrusted code. That absence is not proof that no switch exists.
	- One shape keeps the guarantees, a trusted adapter. A private Convex deployment runs a fixed set of functions that the kernel authors. Guest code never writes a Convex function, and the browser never connects to Convex. The kernel holds the subscription, the authority, the audit log, and the delivery to the browser, so the store is one more resource type behind `dispatch`.
	- The adapter still needs proof in two places. Every function must scope its data by tenant. Recovery must hold when the kernel crashes between the remote commit and its own audit event.
	- The adapter adds one service for each deployment. [ADR 0002](0002-node-process-with-sqlite.md) keeps a deployment to one process and one data directory, and [ADR 0003](0003-app-state-is-a-kernel-capability.md) makes App state a kernel capability.
	- The backend's license is FSL-1.1-Apache-2.0 ([license](https://github.com/get-convex/convex-backend/blob/main/LICENSE.md)). It forbids a "Competing Use", which includes a commercial product that offers substantially similar functionality. This is a risk to check with counsel. It is not a legal conclusion.
	- Defer the adapter. Revisit it when a deployment measures write contention that the writer gate cannot carry, subscription load that the kernel cannot carry, App state beyond the per-App SQLite ceiling of 100 MiB, or a need for more than one kernel machine.
2. **Every capability call names its invocation.**
	- The kernel mints a random id for each invocation. The id is unique across processes and restarts. The drivers carry it in the `invoke` frame and in every `call` frame of the guest protocol and of the isolate supervisor.
	- The guest shim stamps the id from an `AsyncLocalStorage` that it enters for each `invoke`. The wrapper inside the isolate does the same, with the `AsyncLocalStorage` of `nodejs_compat`. The shim marks the invocation inactive before it sends `result`. A call that App code makes outside an active invocation, such as from a timer, never leaves the guest. The guest rejects it with `no_invocation`, so a benign App gets an error and keeps running.
	- The kernel treats a missing id, or an id that is not in flight on that process, as a protocol violation. It stops the process and writes an audit event, as it does for every other violation. Only a frame that neither the shim nor the relay built can name a closed id. On `isolate`, the relay sends a `call` frame only when that call's request body ends, so an un-awaited `put` can reach the relay after `invoke_result`. The relay answers `no_invocation` for any call whose invoke it already answered, so the kernel never sees it.
	- When `result` or a timeout ends an invocation, the kernel closes admission for that invocation. A later `call` that names it is a protocol violation. The kernel waits for the calls that it already accepted to settle. Only then does it seal the read set, settle the flow step outcome, resolve the invoke, and release the writer gate. The shim's `active` flag only keeps a benign App away from that violation.
	- The kernel binds an invocation context to each `invoke`. Its actor is one of three kinds. A person has a user id and a level, `owner`, `user`, or `reader`, as ADR 0018 defines them. A flow has a flow id, a flow version, a run id, and a step id. The lifecycle actor of the kernel runs `init` and stands for no person and no flow.
	- The audit event of each capability call records the actor of its invocation. The App cannot read the actor. An App-visible caller waits for a ticket that needs it.
3. **One writer at a time changes an App.**
	- An invocation is read-only when its actor is a `reader`. Rendering is read-only for every actor, the owner included. The Shell `view` route and the App Gateway `view` and `list` routes run read-only invocations. Writes go only through explicit operations, which are the POST routes, `agos app invoke`, and flow steps.
	- `init` runs once for each Bundle of an App, under the lifecycle actor, with no request arguments, so an App can create its schema. The kernel records the Bundle that `init` ran for in `app.init_bundle`. `init` never runs when an App is created, because the App has no grants yet. It never runs before a read-only invocation, cold or warm, the owner's view included, so a reader or a view never causes a write. It runs under the writer gate before the first write-capable owner or flow invocation on a process when `app.init_bundle` differs from the App's Bundle. The kernel records `init_bundle` only when `init` succeeds or when the App has no `init` method. A failed `init` stays pending and runs again before the next owner or flow invocation. A `user` recipient's write-capable invocation does not run a pending `init`. It gets the App's ordinary error until the owner or a flow runs it, because `init` must never run on a non-owner's behalf, as ADR 0018 lets only the owner change an App's setup. `init` must be idempotent, because a crash between its SQL commit and the record makes it run again. The write set of `init` is a lifecycle event.
	- `init` does not run on every start. `CREATE TABLE IF NOT EXISTS` still fires `SQLITE_CREATE_TABLE`, so an `init` on every start would change the whole App each time.
	- The writer gate belongs to the App, keyed by org and App, and not to a process. An App can have several processes today. One process registry serves the Shell, the App Gateway, and flows.
	- Read-only invocations of one App may run together. An invocation that may write starts only when no other invocation of the App is in flight, and no other invocation starts until it ends. Applying an approved action takes the gate as a writer. It waits in the gate queue outside the per-actor bound and never fails with `busy`.
	- Waiting invocations start in arrival order. A reader that arrives after a waiting writer waits behind it, so a stream of readers cannot starve a writer.
	- At most 32 invocations wait for one App, and at most 4 of them come from one actor. The per-actor bound is keyed by user id for a person and by flow id for a flow. The next one fails with `busy`. An invocation that has not started within the 30 second invoke limit fails with `busy` too.
	- `busy`, `read_only_caller`, and an error from the App never stop the process. The process stops only when it exits, when it is idle, when an invocation times out, or on a protocol violation.
	- `dispatch` refuses every write method of every capability with `read_only_caller` when the call names a read-only invocation. The refusal serves the Shell routes and the App Gateway alike.
	- Access can lapse while an invocation waits or runs. When a queued invocation of a person starts, and before each of its write calls, `dispatch` checks the person's access and level again. A person who lapsed gets the denial.
	- So a write call can be attributed only to the one invocation in flight that may write. A hostile App can name another id that is in flight, and it gains nothing from it. When a writer is in flight, no other id is in flight. When readers are in flight, every id belongs to a read-only invocation. This is how the kernel enforces the rule of ADR 0018 that a reader never causes a write, whatever the App code does.
	- The gate holds for the calls of a reader's own invocation. It does not stop App code from keeping a reader's arguments in memory and writing them during a later invocation of the owner. ADR 0018 does not ask for that, and no kernel check can see it.
	- A hostile App can attribute reads to the wrong one of two concurrent read-only invocations. That only makes its own live views refresh too often or too late.
	- The isolate escape caveat of ADR 0005 does not change. After an escape from workerd, an attacker can act as any isolate App of the workspace.
4. **The kernel records what each call read and changed.**
	- An entry of a read set or a write set names a `kv` key of one resource, a table of one App's `sqlite` database, a whole `kv` resource, or a whole App.
	- The audit log and memory hold each key and each table name as a keyed hash, with a key that only the kernel holds. The kernel generates the key once and keeps it in its data directory, so hashes in the audit log still match after a restart. A `kv` key hash is scoped by org and resource. A table hash is scoped by org and App, because two `sqlite` resources can address the same App database. Key and table names are chosen by the App and can be derived from a source. ADR 0017 keeps source data out of the audit log, and an org admin can read the audit log.
	- A table name has one canonical form. `change-sets.ts` owns one canonicalizer for authorizer output and for the tables of a `trigger.change`. It lowercases ASCII and maps `sqlite_master`, `sqlite_temp_master`, and `sqlite_temp_schema` to `sqlite_schema`, as the prototype measured. A FlowSpec table name is canonicalized the same way.
	- `kv`. A `get` adds its key to the read set. A `list` adds the whole resource, because `list` takes a start key and not a prefix. A `put` and a `delete` add their key to the write set.
	- `sqlite`. A `query` adds the tables of its `SQLITE_READ` authorizer callbacks to the read set. An `exec` adds the tables of its `SQLITE_INSERT`, `SQLITE_UPDATE`, and `SQLITE_DELETE` callbacks to the write set. A schema change in an `exec` adds the whole App.
	- A new Bundle for the App, a grant change, and a process restart change the whole App. These lifecycle events and the writes of `init` refresh live views and never start a flow.
	- A crash can leave a `capability.effect.start` with no outcome. On kernel start, before the scheduler and the change triggers resume, the kernel reconciles each such event. For each orphan it writes a `capability.call` with the same `callId`, the status `unknown`, the whole-App write set, and the original actor. A change trigger can match that event as a data write. An orphan whose actor is the lifecycle actor, which means `init`, stays a lifecycle event and starts no flow. The next start finds nothing to reconcile. Step recovery still reads only its marker.
	- Every `exec` that reached the SQL worker counts as a change, whether it succeeded or failed, because `UPDATE OR FAIL` can commit some rows and then fail. When the worker was killed or the write set is unknown, the write set is the whole App. A call that `dispatch` refused records no write set. A write that waited for approval records its write set when it is applied.
	- The write set goes into the audit event of the write. In the same transaction the kernel adds one to the change sequence of each App and each `kv` resource that the write touches. A change sequence lets the kernel tell whether state moved during a render. It never reaches a browser.
	- A read set lives in memory with its invocation and is never stored. A read set or a write set with more than 1,000 entries collapses to the whole resource or the whole App.
	- The prototype in [`spikes/live-state/`](../../spikes/live-state/README.md) measured whether the authorizer callbacks name every table that a statement reads and writes. They miss four cases, and the rules for misses come from that prototype.
		- A `PRAGMA` callback adds `sqlite_schema` to the read set.
		- An `INSERT` on a user table adds `sqlite_sequence` to the write set, because an `AUTOINCREMENT` insert fires no callback for it.
		- An `ANALYZE` callback adds `sqlite_stat1` to the write set.
		- Any schema change adds the whole App, because `ALTER TABLE ... RENAME` reports only the old name.
	- With these rules the prototype found 0 stale pairs among 137 true overlaps of reads and writes. Cascades need no rule, because SQLite reports every cascaded `DELETE` and `UPDATE`. Recording the tables cost under about 1 µs per statement. The prototype ran on one machine with one SQLite version.
	- A read that calls a function such as `datetime` or `random` reads no table. Its live view refreshes only when one of its tables changes. Refreshing it on a timer is a later product call.
5. **A Live view refreshes an open App.**
	- A Live view is one person's subscription to one App's view, bound to the session that opened it. The browser opens the live view first and gets its id. Each load of the view names the live view id, on the Shell and on the App Gateway. The kernel accepts the id only from the same session for the same App. It then replaces the read set of the live view with the read set of that render. After a POST, the browser reloads through the view route, so the read set always comes from a render.
	- A stream id is random. It is bound to the session, to the Shell or the App Gateway, and to the origin that opened the stream. The route that opens a live view accepts a stream id only from that session and answers 404 otherwise.
	- A render can race a write. When the render starts, the kernel records the change sequences of the App and of every `kv` resource that the App holds a grant to. When it installs the read set, it pushes `stale` at once if one of them moved. A failed render keeps the previous read set, or uses the whole App when there is none.
	- When a committed write set meets the read set of a live view, the kernel marks the live view stale. It waits a coalescing window of 100 ms. It then checks that the session is still active and runs `AppAccess.decide` again for the share, the level, and the requirements. If both pass, it pushes `stale` and nothing else.
	- The browser reloads the view through its normal route, which runs its own decision and its own in-flight recheck. A push carries no App data, so a race between a write and a revoke cannot leak data. There is no diff protocol.
	- A revoke, the end of a share, a level change, a requirement change, and an unpublish end the live view at once, without waiting for a write. So does the expiry or the end of its session. A recheck every 60 seconds catches access that lapses at its source without a kernel event. A publish ends a live view in the Shell, because the Shell does not serve a published App.
	- The Shell and the App Gateway both use server-sent events, with one stream per browser tab for all of that tab's live views. The Shell stream is on the kernel origin with the Shell session. The App Gateway stream is on the App origin with the App session. Each stream refuses a request that carries a disallowed `Origin` or a `Sec-Fetch-Site` other than `same-origin`.
	- A push carries no sequence. On reconnect the browser gets a new stream, opens its live views again on it, and reloads each view through its normal route. That also covers a kernel restart.
	- Limits are 10 live views per person, 100 per App, 2,000 per kernel, and 4 streams per person, below the 6 connections that HTTP/1.1 allows to one origin. They are starting values, like the default limits in `docs/architecture.md`.
	- The kernel audits the start and the end of a live view, with the reason for the end. It does not audit each push.
	- A new Bundle for the App, such as an edit by the agent, changes the whole App, so every live view of the App refreshes.
	- A write from an out-of-date view needs no version token for the checklist template. Its items are append-only, `toggle(index, done)` sets an explicit value, and writes serialize under the writer gate, so a stale index cannot change the wrong item. A version token comes with the first template that deletes or reorders items.
6. **Presence shows who else has an App open.** Presence is the list of people who hold a live view of an App, by display name and level, in the Shell and on the App Gateway. Only the deployment's default provider fills the display name, from its OIDC `name` claim on each sign-in, which covers a default-provider sign-in on the App Gateway. An alternate provider never writes it. The name never falls back to an email address. The kernel pushes it to each live view of that App when the list changes. Only people who pass the decision see it. The kernel does not store it.
7. **A Flow chains App methods.**
	- A Flow is a versioned, validated FlowSpec owned by a workspace. A FlowSpec is data, not code. It lists nodes and the edges between them.
	- Node kinds are a registry. Version 1 has seven kinds.
		- `trigger.manual` starts a run when the owner asks.
		- `trigger.schedule` starts a run from a UTC cron expression. Two runs are at least one minute apart. After downtime the scheduler fires only the latest missed time, once, and writes `flow.schedule.skipped` for the others. A scheduled time that meets `flow_busy` is skipped with `flow.schedule.skipped` too. Re-enabling a flow fires no time that was missed while the flow was disabled.
		- `trigger.change` starts a run when a data write meets the keys of a named `kv` resource or the tables of a named App's `sqlite` database. A data write is a capability call or an applied action. The trigger ignores lifecycle events and writes made by flow runs, so one flow cannot start itself or another flow in a loop. Its run input is the matched count only, because key and table names can be source-derived and are hashed.
		- `app.invoke` invokes a method of an App of the same workspace. Its arguments come from constants, and by JSON pointer from the run input and the outputs of the node's graph predecessors. If the App has no running process, the kernel starts one with the owner's scope and limits.
		- `branch` picks one edge from a fixed set of comparisons on values found by JSON pointer in the run input and the outputs of its graph predecessors. Steps on the edges that it did not pick are skipped. In version 1, no node after a `branch` may join two paths.
		- `approval` waits for the owner to approve or deny. The wait lives on the step, not in the `action` table.
		- `delay` waits for a fixed time, from one minute to 30 days.
	- There is no code node, no HTTP node, and no expression language. Custom logic is an App method, and an App method runs in a sandbox. Connector nodes wait for write connectors.
	- A flow invokes only Apps of its own workspace, through their own grants. It makes no grant. Its invocations have the flow actor and may write, so the writer gate applies. A write that needs approval still waits for the owner, and the approved write keeps its flow actor.
	- In version 1, only the workspace owner creates, edits, enables, and runs a flow. A disabled flow cannot run. A bounded tool, `proposeFlow`, lets the agent propose a FlowSpec that the owner confirms, as `proposeApp` works for Apps. It is a follow-up outside the first release.
	- Disabling a flow takes effect at the step boundary. Effects that the kernel already admitted settle. Before it admits another step, the kernel checks that the flow is enabled. That includes a step after recovery, a delay, an approval, or a retry. A run whose flow is disabled pauses with its next step `ready`. It resumes on enable when an in-flight slot is free, or the owner drops it. A paused run does not count toward the 10 runs in flight. It counts toward the 100 waiting runs, but that bound only refuses new runs. A run that pauses always pauses.
	- The kernel stores flows in four tables, `flow`, `flow_version`, `flow_run`, and `flow_step`.
	- `flow_step` stores the invocation id of each attempt. Before an attempt has any effect, `dispatch` marks the step durably in the same transaction that starts the effect. Recovery reads that marker and never reads the audit log.
	- One reducer owns the step states.

		| From | To | When |
		|---|---|---|
		| `ready` | `started` | The kernel commits `started` with `synchronous = FULL` before it sends the `invoke`. |
		| `ready` | `waiting` | The step is an `approval` or a `delay`. |
		| `ready` | `skipped` | Only edges that a `branch` did not pick reach the step. |
		| `ready` | `done` | The step is a `branch` or a trigger, which the kernel evaluates. |
		| `started` | `done` or `failed` | The App answered, and every write of the invocation that reached the SQL worker returned success. |
		| `started` | `unknown` | The App answered, but the calls that the kernel drained include a write with an unknown outcome, which is `sql_timeout` or `sql_worker` as `isUnknownOutcome` in `store.ts` decides. A SQL worker can time out or run out of memory after it commits. An ordinary SQL error that the App catches does not make the step `unknown`. |
		| `started` | `unknown` | The App never answered, because of a timeout, an exit, or a protocol violation, and the step has an effect marker. |
		| `started` | `failed` | The App never answered, and the step has no effect marker. |
		| `started` | `ready` | The writer gate answered `busy`. The step runs again after a backoff of 1, 2, 4, and then 8 seconds. |
		| `started` | `failed` | The writer gate answered `busy` on the attempt after the 8 second backoff. |
		| `started` | `ready` | The kernel restarted, and the step has no effect marker. This happens once per step. |
		| `started` | `unknown` | The kernel restarted, and the step has an effect marker or was already retried once. |
		| `ready` | `failed` | The owner drops a paused run. |
		| `waiting` | `done` or `failed` | The owner approved or denied, or the delay passed. |
		| `unknown` | `ready` or `failed` | The owner retries or drops the step. |

	- A failed step fails the run, and the run leaves its remaining steps unrun. A denied approval fails the run.
	- The kernel never applies a step twice on its own, as with an action.
	- A scheduled run has a unique key of flow version and scheduled time, so a restart cannot fire it twice.
	- A change trigger keeps its cursor as an audit sequence and keeps at most one queued run. Each enqueue coalesces every match up to the audit head and moves the cursor to that head in the same transaction. When the run cannot start with `flow_busy`, the cursor stays. Enabling or re-enabling a flow sets its cursor to the current head. If retention removed events after the cursor, it writes a `flow.trigger.gap` audit event and resumes from the oldest event that is left. Delivery is complete only within the retention window.
	- Limits are 50 nodes per flow, 10 runs in flight per workspace, 100 waiting runs per workspace, paused runs included, 1 MiB for one step output, the size of a frame, and 30 days of run history. They are starting values.
	- Data moves along a flow, so a flow version records directed links. It links each upstream node to each downstream `app.invoke` that the graph reaches from it. An upstream node is an earlier invoked App, the watched App, the watched `kv` resource, or the flow itself when a version of it carries chat requirements. A link from X to Y means that Y's effective requirements include X's. A link is never removed.
	- Enabling a version commits its links and the requirement-version bumps before the version can run.
	- One helper in the requirements module handles every growth event. The events are a new grant, a seeded resource, a new flow link, and the enabling of a version of a sourced flow. The helper walks write grants and flow links transitively with a cycle guard. It bumps the requirement version of every App whose effective requirements grew, and ends the sessions of each of them, as ADR 0018 does on growth. The live hub ends a live view on any requirement-version bump, so the helper holds no reference to it.
	- When `proposeFlow` lands and the owner confirms a FlowSpec that it made in a chat that read an Approved MCP source, the kernel copies the chat's data requirements onto the `flow`. The confirm creates the flow disabled. When a version of that flow is enabled, the growth helper adds a link from the flow to each `app.invoke` of that version, so the requirements reach the Apps it invokes. Growth runs on enable and not on the disabled confirm. Editing the proposal or deleting the chat does not drop them.
	- A step output is source-derived content. Only the owner sees step outputs.
8. **SQLite stays, and no new store is added.** `kv` and `sqlite` both get live views, presence, and flows.

## Constraints from ADR 0017 and 0018

[ADR 0017](0017-share-sourced-work-with-readers-of-its-sources.md) and [ADR 0018](0018-let-a-teammate-use-a-live-app.md) are accepted and were merged in [PR #43](https://github.com/HugoCL/ag-os/pull/43). The [read-through sharing spec](../../.scratch/read-through-sharing/spec.md#live-state-and-other-backends) sets three rules for any backend that serves App state.

- "Any backend that holds App state is a resource and carries the App's effective requirements." No new store is added, and `kv` and `sqlite` already follow the rule.
- "A sync or subscription channel is another surface. It calls `AppAccess.decide` and rechecks the share, the level, and the requirements before each pushed update." Decision 5 runs the decision before every `stale` and every presence push.
- "A revoke, a level change, or a requirement change ends the subscription." Decision 5 ends the live view at once for each of them.

ADR 0018 says that `dispatch` needs the level of the invocation and leaves the tie between a call and its invocation to the tickets. Decisions 2 and 3 are that tie. Tickets 01 and 02 of this feature land before tickets 04 and 06 of read-through sharing, which use the invocation context and the refusal code `read_only_caller` from the Shell and from the App Gateway.

ADR 0017, as amended in read-through sharing ticket 01, carries requirements through write grants. The amendment is on `feat/data-requirements` and not yet on `main`. An App that reads a resource inherits the requirements of every App that writes it. A flow step writes through the grants of its App, so flows inherit that rule. The flow links of decision 7 add the paths that a flow creates between Apps, and the one function that computes effective requirements follows them.

## Alternatives rejected

- **Convex as a runtime for App functions.** Browsers would bypass `dispatch`, and agent-written code would run outside both drivers and the second boundary. See decision 1.
- **Convex behind a trusted adapter now.** It keeps the guarantees, but it adds a service and a license question, and it still needs proof of tenant scoping and of recovery. Decision 1 defers it until a measured need.
- **Durable Objects as the base for live Apps.** A Durable Object gives one instance for each key that runs one request at a time, SQLite storage, WebSockets and alarms. Those are the writer gate, App `sqlite`, live views and the flow scheduler that this ADR builds. It does not track what a query read, so the read and write sets are still needed. ADR 0001 keeps workerd as one of two runtimes, so Apps in containers would lose these features. App code that runs as a Durable Object class writes `ctx.storage` directly and bypasses `dispatch`, as Convex would. Deferred. When a deployment needs more than one kernel machine, one of the triggers of decision 1, a Durable Object for each App that runs kernel-authored code is a candidate for the trusted adapter. workerd is Apache-2.0, so it raises no license question, and Cloudflare OS uses the same model.
- **Push deltas or query results to the browser instead of `stale`.** That needs a diff protocol and an access recheck for every payload. A push that carries no data cannot leak any.
- **A push frame from the kernel to the guest, so that an App reacts to changes.** Flows and browser reloads already invoke the App again when something changed.
- **A JavaScript expression or code node in flows, as n8n has.** That is untrusted code in the kernel, against rule 1 of the architecture. Custom logic goes in an App method.
- **A capability token for each invocation instead of the writer gate.** The App and the shim share one JavaScript process, so the App can read every token that the shim holds.

## Consequences

- Writes to one App serialize, and a reader waits behind a writer. The queue bound and the invoke limit turn overload into `busy`.
- An App that writes in its `view` stops working on that write. It must move schema setup to `init` and other writes to an explicit operation.
- Invalidation works on whole tables and whole `kv` lists, so views refresh more often than they must.
- Every guest shim and the isolate wrapper change with the protocol. A shim that does not send the invocation id stops at its first call.
- Flows add four tables, a step reducer, and a scheduler loop to the kernel.
- Enabling a flow version can add requirements to an App for good, because the set only grows. That can end recipients' sessions on that App under ADR 0018.
- A change trigger can miss changes that retention removed while the kernel was down. It reports the gap and does not replay it.
- Presence shows each person's name to the others who can open the App. That is a product call, and the maintainer can drop presence without touching the other tickets.
- Flows are owner-only in version 1. Letting a `user` recipient run a flow is a later decision.
