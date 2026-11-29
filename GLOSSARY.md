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
| Observation | A record of a successful capability read that names its process, grant, and resource. |
| Audit event | One entry of the append-only log. It stores the hash of the entry before it. |
| Audit checkpoint | The sequence and hash of an audit event, stored separately by an operator to detect a cut or rewritten log. |
| Connector | Trusted code that talks to an external system and holds its credentials. Cloudflare OS calls it a gatekeeper. Not built yet. |
| Conformance suite | The escape and capability tests that every runtime driver must pass. |
| Control | A run of the same probe with the sandbox off. It shows that the probe works, so that a blocked probe means something. |
| Blueprint | A shareable version of the code of an app, without its data. Not built yet. |
| Agent | A model that acts for a person with narrower grants than the person has. Not built yet. |
| Shell | The web interface. Not built yet. |
| Chat | A private conversation in a workspace. It contains ordered turns. |
| Turn | A user's message and the attempt to produce a reply to it. |
| Theme preset | A versioned set of visual tokens and bundled brand assets for the Shell. |
| App spec | A validated description that the kernel compiles into a Bundle with a trusted template. |
| Chat snapshot | An immutable read-only copy of eligible chat content. |
| App Gateway | The trusted HTTP entry point that checks identity and app access before serving a published App. |
