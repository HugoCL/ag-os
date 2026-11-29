# 10: Give admins a policy and an audit log they can check

**What to build:** An admin of an organization controls what ag-os allows and can check what happened. The admin turns resource types on and off, sets limits inside the bounds that the environment fixes, sets how long the audit log is kept, and reads the log. An operator can check the log against a checkpoint that was stored outside the machine.

**Blocked by:** 08

**Status:** ready-for-agent

- [ ] An admin can turn a resource type off. A new grant of that type is then refused, and the existing grants of that type stop working until it is on again.
- [ ] An admin can lower the process limits and the workspace limits for the org. The environment fixes the upper bound, and a value above it is refused.
- [ ] An admin can set the retention of the audit log. The environment fixes the minimum, and a shorter value is refused.
- [ ] An admin can list users and change a role. The last admin cannot remove their own role.
- [ ] Every admin change writes an audit event in the same transaction as the change. A test makes the audit write fail and shows that the change did not happen.
- [ ] A read through a capability records an observation that names the process, the grant, and the resource. `agos observations list` shows them.
- [ ] `agos audit list` filters by actor, by kind, and by time.
- [ ] `agos audit verify` recomputes the hash chain and exits 0 on an intact log. After a test changes one stored event, it exits with an error that names the first bad event.
- [ ] `agos audit checkpoint` prints the sequence number and the hash of the last event. `agos audit verify --checkpoint` fails when the log no longer contains that event with that hash. Tests cover a log whose tail was cut and a log that was rewritten and rehashed.
- [ ] Removing events older than the retention stores the hash of the last removed event as the new start of the chain, in the same transaction, with an audit event. The rest of the chain still verifies.
- [ ] No admin call can change the sign-in settings or the bounds from the environment. A test tries each.
- [ ] Unit. `pnpm check` is green.
- [ ] Live. A scenario script runs each admin action, takes a checkpoint, runs `agos audit verify`, then alters one event and runs it again. Its output is in the pull request.
- [ ] Perf. `agos audit verify` over 100,000 events finishes in under 5 seconds. Report the measured time and what bounds it.

## Decisions already made

- The hash chain alone detects an accident and a partial edit. It does not stop a person who can rewrite the whole database, because that person can recompute every hash. The checkpoint is what an operator stores elsewhere to detect that.
- Sharing checks that read the observations are not in this spec. The observations are recorded now so that the history exists when sharing arrives.
