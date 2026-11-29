# 07: Give each app durable state

**What to build:** An app with a `sqlite` grant creates tables, writes rows, and reads them back. Its state survives a restart of the app and a restart of the kernel. The app cannot reach the state of another app or a host file through SQL, and a slow query cannot stop the kernel. State is a kernel capability, so it works the same way under every runtime.

**Blocked by:** 04

**Status:** ready-for-agent

- [ ] The `sqlite` resource type gives each app one database file. Two apps never share one.
- [ ] The type has two methods. `query` is a read and `exec` is a write. `query` runs so that SQLite itself refuses any statement that changes the database. A test sends an `INSERT`, a `CREATE TABLE`, and a pragma that writes through `query`, and each is refused.
- [ ] An authorizer allows the operations that `docs/architecture.md` lists and denies the rest. `ATTACH`, `VACUUM INTO`, loading an extension, a trigger, a virtual table, a temporary table, and a pragma outside the list are denied. Each denial has a control that shows the same statement working on a plain connection.
- [ ] Statements run in a fixed pool of worker threads, each with a memory limit. No statement from a guest runs on the main thread of the kernel. A statement that exhausts the memory of its worker returns an error code, and the next statement of another app still works.
- [ ] A statement that runs past its time limit is stopped and returns an error code. The health call of the kernel stays inside its budget while the statement runs.
- [ ] A result larger than the size limit is refused. The quota of a database counts its write-ahead log and its temporary files, and a database at its quota refuses further writes.
- [ ] The effect of `exec` is outside the control database, so the kernel brackets it as rule 6 of `docs/architecture.md` says. One test stops the kernel after the effect and before the outcome, and the audit log then shows the call as unfinished. The event that says the effect is starting is on disk before the statement runs. Another test makes the first audit write fail, and the statement does not run.
- [ ] Values cross the boundary as JSON. The documentation of the resource type says how a blob and a large integer are encoded, and a test covers each.
- [ ] State survives a restart of the app and a restart of the kernel.
- [ ] The rows above pass under every runtime that exists when this ticket lands.
- [ ] Unit. `pnpm check` is green.
- [ ] Live. A scenario script creates a table, restarts the kernel, and reads the row back. Its output is in the pull request.
- [ ] Perf. The bench reports `select 1` through `query` against its budget in `spec.md`, and the health call during a slow statement.

## Decisions already made

- See `docs/adr/0003-app-state-is-a-kernel-capability.md`.
- The spike showed that `DatabaseSync.setAuthorizer` with a denial for `SQLITE_ATTACH` blocks both `ATTACH` and `VACUUM INTO`. This ticket turns that into a default denial with a list of allowed operations.
