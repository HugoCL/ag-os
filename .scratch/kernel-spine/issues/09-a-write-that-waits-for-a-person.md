# 09: Make a write wait for a person

**What to build:** A grant can say that writes need approval. When an app calls a write method under such a grant, nothing happens yet. The app gets back the id of a pending action. A person with access to the workspace sees the action with its method and its arguments, and approves or denies it. The kernel never applies an approved action twice on its own, and an action whose outcome is unknown after a crash is shown to a person, never replayed in silence.

**Blocked by:** 07, 08

**Status:** ready-for-agent

- [ ] A grant carries its approval setting for writes, `auto` or `manual`. A read is never held.
- [ ] A write under a `manual` grant stores an action in state `proposed` and returns the pending form of the call result. The resource is not called.
- [ ] `agos action list`, `agos action approve`, and `agos action deny` work for the owner of the workspace and for an admin. Anyone else is refused.
- [ ] One reducer owns the states and transitions that `docs/architecture.md` lists. No other code changes the state of an action, and a transition that the reducer does not list is refused.
- [ ] Approving an action twice, or from two sessions at the same moment, applies it once.
- [ ] The kernel commits the state `applying` before it calls the resource, and `applied` or `failed` after. The `applying` commit is on disk before the call, as the audit section of `docs/architecture.md` says.
- [ ] Before an action moves to `applying`, the kernel checks again that the grant is live, that the resource type is enabled, and that the app still exists. It does this at approval, at recovery, and at a retry. A test revokes the grant between approval and the effect, and the action becomes `denied`.
- [ ] When the kernel starts and finds an action in `applying`, it moves it to `unknown` and does not call the resource. A person can then retry it or drop it. `agos action retry` warns that the first attempt may have taken effect, and the retry writes its own audit event.
- [ ] Crash tests stop the kernel at three points. After `approved` and before `applying`, the action is applied after the restart. After `applying` and before the effect, the action is `unknown` and the resource did not change. After the effect and before `applied`, the action is `unknown` and the resource changed once.
- [ ] The tests above run against `kv` and against `sqlite`, because one keeps its data in the control database and the other does not.
- [ ] A grant has a limit on actions in `proposed`. A write past the limit is refused with an error code.
- [ ] Revoking the grant denies its pending actions.
- [ ] Each transition writes an audit event that names the person who decided, or the kernel when the kernel decided.
- [ ] Unit. The reducer has a test for every allowed and every refused transition, and `pnpm check` is green.
- [ ] Live. A scenario script makes a pending write, shows that the resource did not change, approves it, and shows the change. Its output is in the pull request.
- [ ] Perf. The bench shows that a read under a `manual` grant costs the same as under an `auto` grant, inside the run to run range.

## Decisions already made

- The kernel never applies an action twice on its own. It does not promise exactly once for an effect outside its control database, and a retry by a person can repeat an effect.
- Simulating the result of a pending write, so that the app can keep working, is not in this spec. Cloudflare OS does it in its gatekeeper kit. See `docs/cloudflare-os.md`.
