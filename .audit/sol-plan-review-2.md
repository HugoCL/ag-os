1. Only **#9 remains open**. The other findings are fixed or explicitly narrowed.

- **#9 — open:** Limits remain per process, workspace, database, or grant. There is no aggregate host admission/storage budget, SQL-worker memory limit, or bounded `kv` storage. Multiple workspaces and sustained audited calls can still exhaust the host. `docs/architecture.md:185`, `.scratch/kernel-spine/issues/05-contain-a-hostile-guest.md:21`, `.scratch/kernel-spine/issues/07-durable-state-for-each-app.md:14`.

2. Contradictions in the rewrite:

- **Mixed-runtime isolation:** The compromised supervisor can impersonate any app in its workspace, yet choosing containers supposedly protects apps there. Workspace-only channel validation does not prevent impersonating a container app’s process. `.scratch/kernel-spine/issues/06-same-app-in-an-isolate.md:11`, `.scratch/kernel-spine/issues/06-same-app-in-an-isolate.md:25`, `docs/architecture.md:177`.
- **“At most once” versus retry:** `unknown → approved` retries the same action even when its first effect committed. That can apply it twice. Either retries need deduplication or the guarantee must explicitly exclude operator retries. `docs/architecture.md:86`, `docs/architecture.md:88`, `.scratch/kernel-spine/issues/09-a-write-that-waits-for-a-person.md:15`.
- **Durability versus recovery:** WAL with `synchronous = NORMAL` permits losing the committed `applying` marker after power loss while an effect in the separate app database survives. Recovery can then replay an apparently `approved` action. `docs/architecture.md:214`, `.scratch/kernel-spine/issues/09-a-write-that-waits-for-a-person.md:14`, `.scratch/kernel-spine/issues/09-a-write-that-waits-for-a-person.md:16`.
- **Conformance gate:** The architecture says both drivers pass the suite; ticket 06 permits documented exceptions and UNPROVEN rows. The architecture needs the same qualification. `docs/architecture.md:179`, `.scratch/kernel-spine/issues/06-same-app-in-an-isolate.md:16`, `.scratch/kernel-spine/issues/06-same-app-in-an-isolate.md:19`.

No wrong ticket numbers or explicit blocking edges that violate number order found.

3. Security decisions still left to the executing agent:

- **Supervisor authority:** Define the exact process identities a workspace supervisor may assert, including whether container processes are excluded. `.scratch/kernel-spine/issues/06-same-app-in-an-isolate.md:11`.
- **Authorization when applying approvals:** Specify rechecking grant revocation, disabled resource types, and current authority immediately before execution—including recovery and manual retry. Revocation currently mentions only pending actions. `.scratch/kernel-spine/issues/09-a-write-that-waits-for-a-person.md:19`, `.scratch/kernel-spine/issues/10-admin-policy-and-a-checkable-audit-log.md:9`.
- **SQL policy:** The required “fixed list” of permitted operations and pragmas is never supplied. `.scratch/kernel-spine/issues/07-durable-state-for-each-app.md:11`.
- **Second-boundary acceptance:** Tests measure candidate boundaries, but no security criterion decides whether runc is sufficient; the ADR explicitly leaves that question open. `.scratch/kernel-spine/issues/02-linux-numbers-and-second-boundary.md:14`, `docs/adr/0005-workerd-inside-a-second-boundary.md:16`.

**Not ready to hand to an unattended agent: the supervisor’s authority does not establish the promised protection for container apps sharing its workspace.**