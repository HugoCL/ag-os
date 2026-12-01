# Glossary

Use these words in code, tickets, and docs. Each word has one meaning.

| Term | Meaning |
|---|---|
| Kernel | The trusted program at the center of ag-os. It owns identity, grants, `dispatch`, and the audit log. Untrusted code never runs inside it. |
| Org | A tenant. Every row in the kernel belongs to one org. |
| Workspace | A group of apps with one owner inside an org. |
| App | An instance of some code with its own state and its own grants. Cloudflare OS calls it a gadget. |
| Bundle | The immutable code of an app. Its id is the hash of its contents. |
| Process | One run of an app. It ends when the app stops. |
| Runtime | Where a process runs. The two runtimes are `isolate` and `container`. |
| Runtime driver | The package that starts and stops processes in one runtime and carries their calls. It holds no policy. |
| Isolate | A V8 isolate inside a workerd process. |
| Guest | The code inside a sandbox, which is the app plus the small shim next to it. |
| Guest protocol | The framed JSON messages between the kernel and a guest. |
| Capability | The ability to call the methods of one resource. A guest holds it only through a binding. |
| Resource | One thing that a grant points at, such as one key-value store or one database. |
| Resource type | The kind of a resource. It declares the methods, their schemas, and whether each one reads or writes. |
| Grant | The record that gives an app access to a resource under a binding name. Revoking it ends the access. |
| Binding | The name under which an app sees a granted resource, as in `env.NOTES`. |
| `dispatch` | The one function that every capability call passes through. |
| Action | A write that waits for a person or was decided by one. |
| Observation | A record of a successful capability read that names its process, grant, and resource. It describes guest reads of kernel resources only. Sharing checks read Data requirements, not observations. |
| Audit event | One entry of the append-only log. It stores the hash of the entry before it. |
| Audit checkpoint | The sequence and hash of an audit event, stored separately by an operator to detect a cut or rewritten log. |
| Connector | Trusted server code that talks to an external system and holds its credentials. Cloudflare OS calls it a gatekeeper. Today ag-os implements read-only MCP connectors for approved chat sources. |
| Conformance suite | The escape and capability tests that every runtime driver must pass. |
| Control | A run of the same probe with the sandbox off. It shows that the probe works, so that a blocked probe means something. |
| Blueprint | A versioned specification for a source-free app. A named recipient can install an empty copy without access to the original App or Bundle. |
| Agent | Server-side code in `packages/agent` that connects an operator-configured model to a narrow kernel port. It streams chat replies and invokes bounded tools, and it cannot create an App, issue grants, or reach the database directly. |
| Shell | The Spanish React web interface in `packages/shell`, served on the kernel's HTTP origin at `/shell`. |
| Destination | Where a person is in the Shell, read from its URL: a new chat, a chat, Agentes, the app list, or an app. It decides what the panel shows and which place in the rail is current. |
| Chat | A private conversation in a workspace. It contains ordered turns. |
| Turn | A user's message and the attempt to produce a reply to it. |
| Trace | What the agent did for a reply, shown under it in the Shell: its reasoning, each tool call with its state, and the sources it read. Each is one line that opens to its detail. It shows only what the reply's stream already sends to the browser. |
| Artifact | The panel in the Shell that shows one thing the agent made, with its own title bar, beside the chat. Today it holds an AppDraft. At 900px and below it replaces the chat until the person goes back. |
| Theme preset | A versioned set of visual tokens and bundled brand assets for the Shell. |
| Precise | The Shell's default look: ink on paper, one hue, a sans for people and a mono for system labels. A Theme preset carries its values. See ADR 0016. |
| Signal | The one hue in a Theme preset. It marks the agent, selection, focus, links, and the first data series. A preset without it falls back to its primary colour. |
| App spec | A validated description that the kernel compiles into a Bundle with a trusted template. |
| AppDraft | An owner-scoped draft record in the kernel that holds a validated `AppSpec` and optional source provenance in state `previewed`, `cancelled`, or `confirmed`. Confirming it compiles the spec with a trusted template into a Bundle and creates one App. |
| App composition | A versioned AppSpec of sections, columns and catalog blocks rendered by the Shell in previews and running apps. |
| App detail block | Shows all fields of the record selected in a state table for the same collection. |
| App board block | Groups records by the options of a form's status field. Moving a card updates that record's status. |
| App source binding | The kernel-owned link from an app to an approved source read. It provides a read-only snapshot and permits refresh only while the owner may still read the source. |
| UiSurface | A versioned, bounded catalog payload of read-only summary and checklist blocks rendered by the trusted `UiSurface` component. In chat the model produces it through `displayUi`, and the Shell draws it only after `parseModelSurface` checks it. Draft previews and running checklist apps pass the component an app checklist instead: rows of text and done state, at most 100, drawn with the same blocks. |
| Chat snapshot | An immutable read-only copy of eligible chat content. |
| Share grant | A revocable record giving one named user in the same org read-only access to an immutable Chat snapshot. Unlike a Grant, which gives an App access to a Resource through a binding, a share grant grants no access to a workspace, live chat, Bundle, or process. An App share is a separate term, and it does reach a running App. |
| App Gateway | The trusted HTTP entry point that checks identity and app access before serving a published App. |
| App session | A short-lived, revocable browser session issued by the App Gateway and bound to one published App origin, user, and access policy version. Control-origin routes for the Shell and RPC never accept it. |
| Identity link | A per-App mapping between an owner's existing ag-os user and a verified issuer and subject from an operator-approved alternate OIDC provider. It is created only after the owner signs in with both accounts and never creates a new org member or grants Shell access. |
| Approved MCP source | An operator-configured HTTPS MCP endpoint, single read-only tool method, server-side credential variable, and explicit org, workspace, and user grant list loaded from `AGOS_MCP_POLICY_FILE`. Reading one records a Data requirement on the Chat. |
| Data requirement | A ledger row that records that a Chat, an App, or a Resource holds content derived from a source. Its `kind` is `mcp_source`, which names a source id, a source key, and the credential reference of the policy entry, or `unverifiable`, which no person satisfies. The `subject_kind` is `chat`, `app`, `resource`, or `flow`. The set only grows, and `verifyRequirements` checks it against the current policy for a recipient. See ADR 0017. |
| Effective requirements | The Data requirements of an App plus the resource requirements of every Resource it holds or held a Grant to with at least one read method. The resource requirements of a Resource are its own plus the effective requirements of every App that holds or held a Grant to it with at least one write method. A method the registry does not know counts as both. Revoked Grants are included, and the kernel computes the set at read time. Flow links add the effective requirements of their upstream nodes. Every decision about an App uses it. See ADR 0017 and ADR 0020. |
| App share | A revocable recipient grant of the kind `app_share`. It lets one named user in the same org open the owner's running App at one of two levels. A `reader` sees the live state and can invoke only read operations, and `dispatch` refuses every write during a reader's invocation. A `user` can also invoke write operations, which go through `dispatch` under the existing grant rules and name the recipient in the audit event. The owner of the App's workspace is a third level and is not a share. An App share grants no workspace, resource, grant, Bundle, process, publication, or access-policy management, and the recipient cannot reshare. See ADR 0018. |
| Agent profile | A versioned, declarative description of how the Agent works for one purpose, with instructions, tools, source hints, and starters. It has no code and grants nothing. A chat pins the profile it starts with. See ADR 0019. |
| Agent marketplace | The set of Agent profiles that one org can use, shown in the Shell as **Agentes**. In this plan only the operator publishes profiles. |
| App starter | An `AppSpec` inside an Agent profile. Choosing it opens an AppDraft preview and creates no App. |
| Invocation | One `invoke` of an App method, from the `invoke` frame to its `result`. The kernel mints a random id for it, every capability call names that id, and the kernel binds an actor to it. The actor is a person with a level, a flow step, or the lifecycle actor that runs `init`. See ADR 0020. |
| Writer gate | The kernel rule, keyed by org and App, that an invocation that may write runs alone on its App, while read-only invocations may run together. A reader's invocation and every view render are read-only, and `dispatch` refuses their writes with `read_only_caller`. |
| Process registry | The one table of running App processes that the Shell, the App Gateway, and flows share. It starts a process when an App has none. |
| Read set | The `kv` keys, `sqlite` tables, whole resources, or whole Apps that one invocation read. The kernel keeps it in memory and never stores it. |
| Write set | The `kv` keys, `sqlite` tables, whole resources, or whole Apps that one write changed. It is recorded, as keyed hashes, in the audit event of the write. Every `exec` that reached the SQL worker has one, even when it failed. |
| Change sequence | A counter for one App or one `kv` resource that moves in the same transaction as each write to it. The kernel uses it to tell whether state moved during a render. It is never sent to a browser. |
| Live view | One person's subscription to one App's view, bound to the session that opened it. When a write set meets the read set of its last render, the kernel checks the session and access again and pushes `stale` with no App data and no sequence, and the browser reloads the view. |
| Live stream | One server-sent connection of one browser tab. It carries every Live view of that tab. Its id is random and works only for the session, the Shell or App Gateway, and the origin that opened it. |
| Presence | The people who hold a Live view of an App, by display name and level. The kernel pushes it to each Live view of that App and never stores it. |
| Flow | A versioned chain of App methods owned by a workspace. Its owner creates, enables, and runs it. Each version is a FlowSpec. |
| Flow link | A directed link that an enabled Flow version records from an upstream node, an earlier invoked App, a watched App or `kv` resource, or the Flow itself when a version carries chat requirements, to a downstream `app.invoke`. The downstream App's effective requirements include the upstream ones. A link is never removed. |
| Flow proposal | A FlowSpec that the agent proposed in a chat with `proposeFlow`, kept for the chat's owner until the owner confirms or cancels it. The agent never creates, enables, or runs a Flow. Confirming creates the Flow disabled with the FlowSpec the owner confirmed as version 1, and copies the chat's Data requirements onto the Flow in the same transaction. |
| FlowSpec | The validated data that describes one Flow version, as nodes of registered kinds and the edges between them. It holds no code and no expression language. |
| Flow run | One execution of a Flow version, started by a Trigger, with its Steps and their outputs. |
| Step | One node of a Flow run, with one state from `ready`, `started`, `waiting`, `skipped`, `done`, `failed`, and `unknown`. The kernel never applies a Step twice on its own. |
| Trigger | The node that starts a Flow run, by hand, on a UTC schedule, or when the Write set of a data write meets named keys or tables. |
| Approval step | A Step of kind `approval` that waits until the workspace owner approves or denies it. Unlike an Action it needs no Grant and no process, and its decision lives on the Step. Denied fails the Flow run. |
