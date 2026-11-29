# 03: Store a workspace, a bundle, and an app through an audited API

**What to build:** The kernel exists and remembers things. From the command line on one machine, a person creates a workspace, uploads a bundle, creates an app that points at the bundle, and lists what exists. The audit log has every step, and `agos audit list` shows it. Nothing runs yet.

There is no sign-in yet. The kernel runs in a local owner mode that a development flag turns on.

**Blocked by:** 01

**Status:** ready-for-agent

- [ ] The kernel stores orgs, workspaces, bundles, apps, and audit events in SQLite, with numbered migrations. The kernel generates every id, and every row has an org.
- [ ] A bundle is immutable. Its id is the SHA-256 of its manifest in the canonical form that `docs/architecture.md` defines. Uploading the same files twice gives the same id.
- [ ] An upload with a hostile path is refused before anything is stored. Hostile means empty, absolute, with a `.` or `..` segment, with a backslash, or with a NUL. A file or a bundle above its size limit is refused too.
- [ ] An app can point only at a workspace and a bundle of its own org. An id from another org is refused, with a test.
- [ ] Each change commits in one transaction with its audit event, and each audit event stores the hash of the event before it. A test makes the audit write fail and shows that the change did not happen.
- [ ] The API is Cap'n Web over a WebSocket. `agos` has commands to create and list workspaces, upload a bundle, create and list apps, and list audit events.
- [ ] Local owner mode starts only with the development flag and listens only on the loopback address. It needs a random token that the kernel writes to a file only its own user can read.
- [ ] The API refuses a connection without the token, and a connection whose `Origin` header is not on its allow list. Each refusal has a test, and a control with the token succeeds.
- [ ] Unit. Each refusal above has a test, and `pnpm check` is green.
- [ ] Live. A scenario script drives `agos` through every step and prints the audit events. Its output is in the pull request.
- [ ] Perf. None. Nothing here is a hot path. Say so in the pull request.

## Decisions already made

- The data model and the bundle manifest are in `docs/architecture.md`.
- App code is a bundle, not a git repository. See `docs/adr/0006-bundles-before-git.md`.
- A web page that a person visits can try to open a WebSocket to the loopback address. The token and the `Origin` check are what stop it.
