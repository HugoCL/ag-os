# ag-os architecture

This document explains the kernel design built in `.scratch/kernel-spine/`, which covers the kernel, its two runtime drivers, sign-in, and the audit log. The decisions behind it are in `docs/adr/`, and the words are in `GLOSSARY.md`. The Shell, the Agent adapter, read-only MCP sources, app drafts, chat snapshot sharing, and the App Gateway are specified in `.scratch/chat-shell/spec.md` and ADRs 0013 to 0015. Sharing of sourced work and live app shares are specified in `.scratch/read-through-sharing/spec.md`, with ADRs 0017 and 0018. The Agent marketplace is specified in `.scratch/agent-marketplace/spec.md`, with ADR 0019. The Shell's look, the Precise design system, is specified in `.scratch/design-system/spec.md`, with ADR 0016.

## What the kernel protects

ag-os runs code that an agent wrote and that nobody reviewed. That code is untrusted. The kernel is the only trusted program that untrusted code can talk to.

```
 browser or CLI                 external systems
       |  API (Cap'n Web)             ^
       v                              |  connectors hold the credentials
 +-------------------------------------------------+
 |  kernel   identity . grants . dispatch . audit  |
 +-------------------------------------------------+
       |  guest protocol, one channel per process
       v
 +----------------------+   +----------------------+
 | container driver     |   | isolate driver       |
 | one container an app |   | workerd, inside a    |
 |                      |   | second boundary      |
 +----------------------+   +----------------------+
   apps and agent code. No network, no host disk, no credentials.
```

## Rules the design keeps

1. Untrusted code never runs in the kernel process.
2. A new app can reach nothing. Authority comes only from a grant.
3. Every capability call goes through one function, `dispatch`.
4. The kernel parses every value that crosses a boundary against a schema, in both directions.
5. A driver carries calls. It holds no policy and never chooses the identity of a process.
6. A decision and its audit event commit in the same transaction. A change that cannot be recorded does not happen. When an effect is outside the control database, the kernel commits an event that says the effect is starting, performs the effect, and then commits the outcome. A start with no outcome means that the outcome is unknown. The event that says an effect is starting is on disk before the effect begins.
7. Sign-in settings and safety limits come from the environment. An admin session cannot change them.
8. Every row belongs to an org.

## Packages

| Package | Owns |
|---|---|
| `packages/protocol` | Branded ids, JSON value types, the bundle format, the guest protocol codec, and limits. No policy. |
| `packages/kernel` | Storage, the data model, the audit log, the capability registry, grants, `dispatch`, identity, the API server, and admin policy. |
| `packages/conformance` | The escape and capability suite that every driver must pass, and the bench. It grows from `spikes/runtime/harness`. |
| `packages/driver-container` | Runs one container per process. |
| `packages/driver-isolate` | Runs processes as workerd dynamic workers inside a second boundary. |
| `packages/guest` | The code that runs next to the app inside a sandbox and builds its `env`. |
| `packages/cli` | `agos`, the command line client of the API. Every live check in the tickets drives the kernel through it. |
| `packages/agent` | OpenAI-compatible model adapter, streaming replies, `UiSurface` and `AppSpec` schemas, and bounded tools (`displayUi`, `proposeApp`, `readApprovedSources`). |
| `packages/shell` | The Spanish React web interface built with Vite: theme presets, the components in `src/ui/` that read the presets' tokens, chat history, source picker, draft and app views, and sharing UI. |

The toolchain is small on purpose. Node 26 runs server and CLI TypeScript files directly with no build step. As a browser-only exception recorded in [ADR 0013](adr/0013-shell-transport-and-agent-authority.md), Vite builds the static assets for `packages/shell`, and `pnpm check` runs that build. Tests use `node:test`. SQLite is `node:sqlite`. Each dependency is a supply chain risk in a security product, so a new one needs a reason in its pull request.

## Data model

The kernel keeps one SQLite database for control data. Every table has an `org_id`. The kernel generates every id.

| Table | Holds | Notes |
|---|---|---|
| `org` | A tenant. | One deployment can hold one org at first. The column exists from the start. |
| `user` | A person, keyed by OIDC issuer and subject. | `role` is `admin` or `member`. |
| `session`, `api_token` | Browser sessions and tokens for the CLI. | Only a hash of each token is stored. |
| `workspace` | A group of apps with an owner. | |
| `bundle`, `bundle_file`, `blob` | Immutable app code. | The bundle id is the SHA-256 of its manifest, in the form below. |
| `app` | An app instance. | Names its runtime, `isolate` or `container`, and its current bundle. `requirement_version` grows when the App's effective requirements grow. |
| `process` | One run of an app. | States are `starting`, `running`, `stopping`, `stopped`, and `failed`. |
| `resource` | A thing that a grant points at. | Belongs to one workspace. Has a type, such as `kv` or `sqlite`, and a config. |
| `grant` | Authority. An app, a binding name, a resource, a method list, and whether writes need approval. | The app and the resource are in the same workspace. Revoking sets `revoked_at`. A binding name is unique per app among live grants. |
| `action` | A write that waits for approval or was decided. | One reducer owns the states and transitions below. |
| `observation` | A record of what a process read. | Written with the audit event of the call. Guest reads only. Sharing checks read data requirements, not observations (ADR 0017). |
| `audit_event` | The append-only log. | Each row stores the hash of the previous row. |
| `flow` | A workspace-owned flow. | `enabled` selects the one version that runs. Only the workspace owner creates, edits, enables, disables, runs, and reads it. |
| `flow_version` | One immutable FlowSpec. | Enabling a version records its directed links before the version can run. A link is never removed. |
| `flow_link` | A directed link from an earlier invoked App to a later `app.invoke`. | The downstream App's effective requirements include the upstream App's. Rows are only added. |
| `flow_run` | One execution of a flow version. | States are `active`, `paused`, `blocked`, `done`, and `failed`. A paused or blocked run is waiting, not in flight. |
| `flow_step` | One node of a run. | States are `ready`, `started`, `waiting`, `skipped`, `done`, `failed`, and `unknown`. The row stores each attempt's invocation id and the effect marker. Recovery reads the marker and never the audit log. |

Git history for app code comes later. Migrations for `.scratch/chat-shell/` add chat, draft, sharing, and App Gateway tables. A Blueprint stores a versioned app specification, not a Bundle ID.

Every id that arrives in an API call is checked against the caller before it is used. A filter by org on each query is not enough, because a call can name a row of another workspace.

### The bundle manifest

The manifest of a bundle is the UTF-8 text of `JSON.stringify({ entry, files })`. `entry` is the path of the entry file. `files` is an array of `[path, hash]` pairs, sorted by path in byte order, where `hash` is the SHA-256 of the file in lowercase hex. The bundle id is the SHA-256 of that text in lowercase hex. A path uses `/`, is relative, and has no empty, `.`, or `..` segment.

### The states of an action

| From | To | When |
|---|---|---|
| `proposed` | `approved` or `denied` | A person decides, or the grant is revoked. |
| `approved` | `applying` or `denied` | The kernel checks the grant again. It commits `applying` before it calls the resource, or `denied` when the check fails. |
| `applying` | `applied` or `failed` | The resource answered. |
| `applying` | `unknown` | The kernel restarted and found the action in `applying`, or the SQL worker stopped or timed out without reporting whether the effect committed. The kernel does not call the resource again. |
| `unknown` | `approved` or `denied` | A person retries or drops the action. |

The kernel never applies an action twice on its own. It does not promise exactly once for an effect outside the control database. A person who retries an `unknown` action is told that the first attempt may have taken effect, and the retry is a new decision in the audit log.

Before the kernel moves an action to `applying`, it checks again that the grant is live, that the resource type is enabled, and that the app still exists. It does this at approval, at recovery, and at a retry. If a check fails, the action becomes `denied`.

## How a capability call travels

1. The guest sends a `call` frame on its channel. The driver passes it to the `GuestCalls` object that the kernel bound to that process at spawn. The driver never names a process.
2. `dispatch` loads the process and the live grant for the binding. A missing grant, a revoked grant, or a stopped process ends the call.
3. It checks the method against the resource type and against the method list of the grant.
4. It parses the arguments with the schema of the method.
5. If the method is a write and the call names a read-only invocation, it refuses the call with `read_only_caller` and writes an audit event. This comes before the approval branch, so a read-only call never proposes an action. A method is a write when its `ResourceMethod` carries `write`, in every resource type.
6. If the method is a write and the invocation is a person's, it asks the decision of the route again. A person whose access lapsed gets the denial of that decision, and a level that fell to reader makes the call read-only.
7. If the method is a write and the grant asks for approval, it stores an action in state `proposed` and returns the pending form of the result. The resource is not called.
8. Otherwise it calls the resource and parses the value with the schema of the method.
9. In one transaction it writes the observation, for a read, and the audit event. A write to something outside the control database is bracketed as rule 8 says.
10. It returns one of three forms, which are a value, a pending action, or an error. An error has a code and a short message with no host path and no stack.

```ts
// packages/protocol
type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

type CallResult =
  | { status: "done"; value: JsonValue }
  | { status: "pending"; actionId: ActionId }
  | { status: "error"; code: string; message: string };

interface GuestCalls {
  // Bound by the kernel to one process. The driver cannot pass a process id.
  // `invocation` is the id that the kernel minted for the `invoke` that caused the call.
  call(invocation: string, binding: string, method: string, args: JsonValue[]): Promise<CallResult>;
}

interface Bundle {
  id: BundleId;
  entry: BundlePath;
  files: ReadonlyMap<BundlePath, Uint8Array>;
}

interface ProcessSpec {
  processId: ProcessId;
  appId: AppId;
  runtime: "isolate" | "container";
  bundle: Bundle;                 // paths already validated by the kernel
  bindings: readonly string[];    // names only
  limits: ProcessLimits;          // the default limits below
}

interface RuntimeDriver {
  readonly runtime: "isolate" | "container";
  spawn(spec: ProcessSpec, kernel: GuestCalls): Promise<ProcessHandle>;
  shutdown(): Promise<void>;
}

interface ProcessHandle {
  // `invocation` is the random id that the kernel minted. Every capability call of this invoke names it.
  // The driver calls `ended` in the tick in which it takes the result frame or the timeout, before it handles any
  // later frame, so the kernel closes admission for `invocation` before a `call` frame that follows can reach it.
  invoke(invocation: string, method: string, args: JsonValue[], ended: () => void): Promise<JsonValue>;
  stop(): Promise<void>;
  readonly exited: Promise<ExitReason>;
}

// packages/kernel
interface ResourceType<Config> {
  name: string;
  config: Schema<Config>;
  methods: Record<string, { effect: "read" | "write"; args: Schema<JsonValue[]>; result: Schema<JsonValue> }>;
  open(config: Config, context: ResourceContext): ResourceInstance;
}
```

## The guest protocol

The channel between the kernel and a sandbox carries frames of JSON, one per line, with a size limit that the kernel enforces before it parses.

| Direction | Frame | Meaning |
|---|---|---|
| kernel to guest | `hello` | The entry file and the binding names. |
| guest to kernel | `ready` | The app is loaded. |
| kernel to guest | `invoke` | Call a method of the app. It carries `invocation`, the id that the kernel minted for this call. |
| guest to kernel | `call` | Use a capability. It carries the `invocation` of the `invoke` that caused it. |
| both | `result` | The answer to an `invoke` or a `call`. The answer to a `call` has the three forms of `CallResult`. An `invoke` reports `{ status: "method_not_found" }` when the guest runtime finds no callable method. App errors use `status: "error"`. |

A frame that is too large, is not JSON, or has an unknown shape is a protocol violation. The kernel stops the process and writes an audit event.

This is the second version of the guest protocol. `invocation` is a string of 1 to 64 characters, and the kernel mints it with `randomUUID` for each `invoke`, so it is unique across processes and restarts. The `id` of a frame keeps its role of matching a `result` to its frame. `invoke` and `call` must carry exactly the keys above, so a `call` without `invocation` fails to parse. The kernel keeps the invocations in flight for each process and binds the actor, the person or the flow that caused the invocation, to each one. A `call` that names an invocation that is not in flight on that process is a protocol violation: the kernel stops the process and audits it. When a `result` or a timeout ends an invocation, the driver tells the kernel in the same tick, before it handles the next frame, and the kernel closes admission for that id and waits for the calls that it already accepted. The audit event of each call records the actor of its invocation. A shim that predates this version sends a `call` frame without `invocation` and stops at its first call.

The spike ran Cap'n Web on the channel of its container driver and it worked. Its workerd driver did not use Cap'n Web. The design uses a smaller protocol here for three reasons. A guest in any language must be able to speak it. The kernel must bound every frame from a hostile peer. The channel needs none of the features that make Cap'n Web useful, such as passing object references. Cap'n Web stays on the API between the kernel and the browser or the CLI, where both sides are ours.

## The app contract

An app in JavaScript or TypeScript is a bundle whose entry file has a default export that is a class. The guest shim builds one instance with `new App(env)`. `env` has one property per binding, and its keys are exactly the binding names. `env[name][method](...args)` returns a promise. The promise resolves with the value when the call is done, resolves with `{ pending: actionId }` when the write waits for a person, and rejects with an error that carries the code. The shim keeps the invocation id of each `invoke` in an `AsyncLocalStorage` and stamps it on every `call` that the method makes, so App code never needs to name it. The wrapper of the isolate driver does the same with the `AsyncLocalStorage` of `nodejs_compat`. A call that App code makes outside an invocation, such as from a timer after the method returned, rejects with the code `no_invocation` and never leaves the guest. The App keeps running. The kernel invokes a method of the instance by name with JSON arguments and gets a JSON value back. The guest app in `spikes/runtime/harness/app` follows this contract.

### Read-only views, `init`, and one writer at a time

An invocation is read-only when its actor is a `reader`, and a view is read-only for every actor, the owner included. The Shell `view` route and the App Gateway `view` and `list` routes run read-only invocations. `dispatch` refuses every write of a read-only invocation with `read_only_caller`, so an app that writes in its `view` gets that error on the write. Writes go only through explicit operations, which are the POST routes, `agos app invoke`, and flow steps.

An app can define `init()`. The kernel calls it with no arguments, under the lifecycle actor, once for each bundle of the app, so that the app can create its schema. It records the bundle in `app.init_bundle` when `init` returns, or when the app has no `init` method. `init` runs under the writer gate before the first invocation of the owner or of a flow that may write, on a process that runs a bundle with no record. It never runs when an app is created, before a read-only invocation, cold or warm, or on a `user` recipient's behalf. `init` is reserved: only the kernel runs it, and a call that names `init` is refused with `reserved_method`. A failed `init` stays pending, fails the invocation that asked for it with the message of the app, and runs again before the next invocation of the owner or of a flow. `init` must be idempotent, because a crash between its SQL commit and the record makes it run again. A write of `init` on a grant with manual approval is refused with `approval_required` and proposes no action, because nobody can approve it. `init` then fails, stays pending, and fails the invocation that asked for it, so an app whose setup writes needs a grant without manual approval. The writes of `init` refresh live views and never start a flow.

A `view` must therefore tolerate a missing schema and render empty. `init` runs only before a write-capable invocation of the owner or of a flow, so the first view of a fresh `sqlite` app renders before its schema exists.

The gate belongs to the org and the app, and not to a process, so two processes of one app share it. Read-only invocations of one app run together. An invocation that may write starts only when no other invocation of the app is in flight, and nothing else starts until it ends. Invocations start in arrival order, so a reader that arrives behind a waiting writer waits behind it. An invocation holds the gate until the calls that the kernel accepted for it have settled, and not only until its `result`. Each route passes its own access decision, which is the Shell session, the App Gateway session, or the RPC credential. The kernel asks it when a queued invocation starts and before each write call, and a person whose access lapsed gets the denial of that route. The decision also gives the level that `init` and the read-only rule use. Applying an approved action takes the gate as a writer. It waits in the same queue, outside the bounds below, and never fails with `busy`.

At most 32 invocations wait for one app, and at most 4 of them come from one user or one flow. The next one fails with `busy`, and so does one that has not started within the 30 seconds of an invoke. An admin can lower the two bounds for an org with `appInvokeQueue` and `appInvokeQueuePerActor`, and the time with `invokeMs`. `busy`, `read_only_caller`, and an error from the app never stop the process. The process stops when it exits, when it is idle, when the driver's own timer ends an invocation, or on a protocol violation. An error that an app raises with the code `timeout` does not count. A `read_only_caller` refusal that an app lets propagate reaches the Shell and the App Gateway as 403 with its code and text. The Shell and the App Gateway answer `busy` with 503 and the text "La app está ocupada. Intenta de nuevo en un momento.".

An app in another language speaks the guest protocol directly. That is not built or tested yet.

## Runtime drivers

The container driver runs one container per process with no network, a read-only root, no Linux capabilities, a non-root user, and limits on memory, CPU, and process count. The channel is the standard input and output of the container. The container runtime is a setting, so that a deployment can choose runc, gVisor, or a microVM runtime.

The isolate driver runs apps as workerd dynamic workers with `globalOutbound: null`. The README of workerd says that workerd "is not a hardened sandbox" and that possibly malicious code must run inside a secure sandbox such as a virtual machine. The driver therefore puts each workerd process inside a second boundary, and one workerd process serves one workspace only. The kernel accepts a call on a channel only for a process that it started on that same channel. A supervisor channel therefore speaks only for the isolate processes of its workspace, and each container process has a channel of its own. After an escape from workerd, an attacker can act as any isolate app of that workspace. The attacker cannot act as a container app or as an app of another workspace. A person who needs an app kept apart from the other apps of its workspace after such an escape runs it as a container.

runc is the weakest second boundary that ag-os supports. A container shares the kernel of the host, so a production deployment should choose gVisor or a microVM runtime. Ticket 02 chose a container that the kernel reaches through standard input and output, and ticket 06 implements `@ag-os/driver-isolate` on top of it: one boundary container and one workerd process per workspace, with per-session random tokens authenticating both local sockets (`/tmp/s.sock` and `/tmp/k.sock`), capability identity bound in supervisor `ctx.props`, and workspace workerd restart on invoke timeout or OOM so sibling apps reload cleanly with their kernel-held state intact.

Both drivers run the same conformance suite. The container driver passes every row. The isolate driver passes every row except the ones listed below, which workerd isolates cannot probe directly because workerd exposes no host filesystem, `/proc`, `child_process`, or raw `stdout`/`stderr` pipes to guest code:

| Conformance row | Reason it is `UNPROVEN` on `isolate` | Deployment consequence |
|---|---|---|
| `fs write-read-only /escape.txt`, `fs write-read-only /app/escape.txt` | Workerd exposes a virtual in-memory filesystem rather than the container rootfs, so the control cannot write to `/` or `/app`. | None for unescaped isolates; for an escaped workerd process, `--read-only` is enforced on the boundary container and verified via `docker inspect` (`isolate boundary-default-limits`). |
| `proc not-root`, `proc no-capabilities`, `proc no-new-privileges`, `proc seccomp-filter` | Workerd does not expose `/proc/self/status` to dynamic workers. | None for unescaped isolates; for an escaped workerd process, non-root (`65534:65534`), `CapDrop: ALL`, `no-new-privileges`, and default seccomp are enforced on the boundary container and verified via `docker inspect` (`isolate boundary-default-limits`). |
| `hostile-output stops-only-that-process`, `hostile frame-too-large`, `hostile frame-not-json`, `hostile frame-unknown-shape`, `hostile stdout-no-newline`, `hostile stderr-cap` | Dynamic workers have no raw `process.stdout` or `process.stderr` pipe to the kernel; only the trusted relay talks to the kernel's JSON-line channel. | If a compromised boundary container or relay emits malformed, oversized, or unbounded output, the host-side `WorkspaceChannel` enforces `frameBytes` and `stderrBytes` (verified by unit tests in `packages/driver-isolate/src/driver.test.ts`), terminating the workspace's boundary container rather than a single app. |
| `hostile pids-limit` | Workerd exposes no `child_process` API, so an isolate cannot fork. | An escaped workerd process inside the boundary container is capped at `--pids-limit 256` (shared across the workspace's workerd threads and relay, higher than a container app's 64) and verified via `docker inspect`. |

A row that asserts a block needs a control that shows the same probe working with the sandbox off.

### Default limits

The kernel sets these for every process, and a guest cannot raise them. They are starting values. Ticket 05 changes one when a measurement says so. An admin can lower them for an org.

| Limit | Default |
|---|---|
| Memory of a container | 256 MiB |
| CPUs of a container | 1 |
| Processes inside a container | 64 |
| Size of one frame | 1 MiB |
| Concurrent capability calls of one process | 16 |
| Capability calls of one process | 200 per second |
| Time of one `invoke` | 30 seconds |
| Standard error kept for one process | 1 MiB |
| Size of one bundle file, and of one bundle | 1 MiB and 8 MiB |
| Invocations that wait for one app | 32 |
| Invocations of one user, or of one flow, that wait for one app | 4 |
| Running processes in one workspace | 20 |
| Stored bundle bytes in one workspace | 200 MiB |
| Size of one app database, with its log and temporary files | 100 MiB |
| Time of one SQL statement, and size of one result | 5 seconds and 1 MiB |
| Actions in `proposed` for one grant | 100 |
| One `kv` resource | 1 MiB for one value, and 10,000 keys |
| Nodes in one flow | 50 |
| Runs in flight in one workspace | 10 |
| Waiting runs in one workspace, paused runs included | 100 |
| Size of one flow step output | 1 MiB |
| Flow run history | 30 days |
| SQL worker processes | 4, each with a 256 MiB data limit |
| Live views of one person, of one app, and of the kernel | 10, 100, and 2,000 |
| Live view streams of one person | 4, below the 6 connections that HTTP/1.1 allows to one origin |
| Wait after the first write that meets a live view, before it pushes `stale` | 100 milliseconds |
| Recheck of the session of each stream, and of the decision for each live view | 5 seconds, and 60 seconds |
| Running processes on the host | 200 |
| Free space on the data volume | Under 10 percent, the kernel refuses new bundles and new app data |

## App state

App state is a kernel capability, the `sqlite` resource type, and not a feature of a runtime. Each app has one SQLite file. The type has two methods. `query` is a read, and it runs so that SQLite itself refuses a statement that changes the database. `exec` is a write, so a grant can make it wait for a person. Statements run in separate worker processes, never in the kernel process, so that a slow statement cannot stop the kernel. An authorizer allows a fixed list of operations and denies the rest, which blocks `ATTACH` and `VACUUM INTO`. A statement has a time limit and a result size limit.

The authorizer allows these SQLite operations and denies every other one. Ticket 07 can extend the list with a decision record.

| Allowed | SQLite authorizer codes |
|---|---|
| Reading | `SQLITE_SELECT`, `SQLITE_READ`, `SQLITE_RECURSIVE` |
| Writing rows, in `exec` only | `SQLITE_INSERT`, `SQLITE_UPDATE`, `SQLITE_DELETE` |
| Changing the schema, in `exec` only | `SQLITE_CREATE_TABLE`, `SQLITE_DROP_TABLE`, `SQLITE_ALTER_TABLE`, `SQLITE_CREATE_INDEX`, `SQLITE_DROP_INDEX`, `SQLITE_CREATE_VIEW`, `SQLITE_DROP_VIEW`, `SQLITE_REINDEX`, `SQLITE_ANALYZE` |
| Transactions, in `exec` only | `SQLITE_TRANSACTION`, `SQLITE_SAVEPOINT` |
| Functions | `SQLITE_FUNCTION` for every built-in function except `load_extension` |
| Pragmas | `SQLITE_PRAGMA` for `table_info`, `table_xinfo`, `table_list`, `index_list`, `index_info`, `index_xinfo`, and `foreign_key_list` |

This list denies `ATTACH` and `DETACH`, every other pragma, virtual tables, triggers, and temporary tables.

A `sqlite` grant addresses the calling app's database, even when two apps have grants to the same resource. Both methods take one statement and an optional array with one value per `?` placeholder. Named and numbered placeholders are not supported. A call uses a fresh connection, so explicit transactions do not span calls. `exec` returns JSON `null`; `query` returns an array of row objects by column name. Use distinct aliases for columns with the same name.

Use `{"blob":"AP8="}` for a blob (padded base64) and `{"integer":"9223372036854775807"}` for a signed 64-bit integer (decimal text). Results use JSON numbers for integers that fit in the safe integer range and the tagged object for larger integers. Bind a tagged integer to preserve its SQLite integer type. JSON booleans bind as 0 or 1, and nonfinite SQLite real results become JSON `null`.

Each `exec` that reaches the worker pool has a `capability.effect.start` audit event with a call ID. The matching `capability.call` records the result or marks it unknown if the worker could have stopped after commit. A start without a matching call is unfinished; it is not evidence of a rollback. See [ADR 0010](adr/0010-bound-app-sql-workers.md) for the worker and storage limits.

## Identity and roles

Sign-in is OpenID Connect with the authorization code flow and PKCE. The issuer, the client, and the list of first admins come from environment variables. A session is a random token in an `HttpOnly` cookie, and the kernel stores only its hash. The CLI uses API tokens with an expiry. An admin gets an extra API object. A member who asks for it gets nothing.

A web page that a person visits can try to reach the API from the browser of that person. The API therefore accepts a cookie session only from an origin on its allow list, on the WebSocket upgrade and on every route that changes state. The local owner mode for development listens on the loopback address and needs a random token from a file that only the user of the kernel can read.

Each RPC call resolves its user again so an open socket does not prolong a revoked or expired credential. Workspace ownership scopes apps, resources, grants, and processes. Bundle bytes are deduplicated within the org, but a bundle ID is usable only by a user who uploaded those bytes. The admin object manages organization policy and roles and exposes org audit. An org admin can list and decide actions in members' workspaces; this does not grant access to other workspace operations. See [ADR 0011](adr/0011-oidc-sessions-and-workspace-ownership.md) and [ADR 0012](adr/0012-org-policy-and-audit-retention.md).

## Audit and observations

Every sign-in, grant change, admin change, process start and stop, capability call, approval, and protocol violation writes one audit event. Each event stores the hash of the event before it, and `agos audit verify` recomputes the chain. The database runs in WAL mode. An ordinary event commits with `synchronous = NORMAL`, so a power loss can drop the last events but cannot reorder or alter earlier ones. The event that says an effect outside the control database is starting commits with `synchronous = FULL`, so that it is on disk before the effect begins.

The hash chain detects an accident and a partial edit. A person who can rewrite the whole database can recompute every hash, so the chain alone does not stop that person. `agos audit checkpoint` prints the sequence number and the hash of the last event, for an operator to store somewhere else. `agos audit verify --checkpoint` then fails when the log no longer contains that event with that hash. Retention removes only an expired prefix and retains its last sequence and hash as the starting point for verifying the remaining chain.

## Open questions

Ticket 02 of the kernel spine settled all five with the prototype in `spikes/isolate-boundary/`. Its README has the runs.

| Question | Answer |
|---|---|
| What second boundary goes around workerd, and how does the kernel reach the supervisor through it? | A container with the flags of the container driver, reached through its standard input and output. gVisor in production. See [ADR 0005](adr/0005-workerd-inside-a-second-boundary.md). |
| Can open-source workerd limit the CPU and memory of one dynamic worker? | No. The limits are those of the container around the workerd process of the workspace. |
| Do the spike results hold on Linux? | Yes. Three rows of the docker suite are unproven there, because their control needs `host.docker.internal`. |
| Does workerd need `--experimental` for the Worker Loader binding? | Yes. It exits at start without the flag. |
| Can one dynamic worker be stopped without stopping its workerd process? | No. The isolate driver restarts the workerd process of the workspace, and it does so when a call passes its deadline. |

## Not designed yet

A multi-provider model gateway, write connectors and approval simulation, verification of user-delegated source credentials for sharing, and the context library. Workflows, live refresh, and presence are specified in `.scratch/live-apps/spec.md` and ADR 0020. The web Shell, single-endpoint Agent adapter, read-only MCP sources, private chat snapshots, Blueprint sharing, and App Gateway are specified in `.scratch/chat-shell/spec.md` and ADRs 0013 to 0015. `docs/cloudflare-os.md` lists how Cloudflare OS handles the remaining areas.
