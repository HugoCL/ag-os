# Kernel spine

This spec plans the first part of ag-os. It builds a kernel that runs an untrusted app in a container or in an isolate, gives the app only the capabilities it was granted, records every decision, and lets an organization sign in with its own identity provider. The work is eleven tickets in `issues/`, one pull request each.

The spec is written for a session that starts with only this repository. Read these before the first ticket, in this order.

1. `AGENTS.md` for the rules and the commands.
2. `GLOSSARY.md` for the words.
3. `docs/architecture.md` for the design, and `docs/adr/` for the decisions behind it.
4. `spikes/runtime/README.md` for what the prototype proved and what it did not.
5. `docs/cloudflare-os.md` when a ticket touches something Cloudflare OS already solved.

## Done means

All of this holds on a clean Linux machine with Docker, with outbound network traffic blocked.

- One command starts ag-os with a test identity provider.
- A script signs in as an admin and as a member, creates a workspace, and uploads one bundle.
- The same bundle runs as a container app and as an isolate app.
- The conformance suite shows that neither app reaches the network, host files, host secrets, or the other app. Every row that asserts a block has a control.
- Each app receives a `kv` grant and a `sqlite` grant and uses them.
- A write waits for approval, a person approves it, and it is applied once.
- A grant is revoked and the next call fails.
- `agos audit verify` reports an unbroken chain that contains every step above.

## Rules for every ticket

- Work the tickets in number order. The numbers respect every **Blocked by** line.
- One ticket is one branch and one pull request. The pull request of ticket 01 targets `main`. Every other pull request targets the branch of the ticket before it. The stack is one line, so the head of each pull request contains every ticket before it, and a check that passes there passes on the whole.
- Never merge. A person merges, from the bottom of the stack. After a merge, rebase the rest of the stack onto `main`.
- A fix to an earlier ticket goes into the branch of that ticket. Then rebase the branches above it.
- Tests alone are not sufficient verification. A ticket is verified only when its unit, live, and perf boxes are all checked. A live box drives the real program with a concrete scenario. A perf box names the metric, the probe, the baseline, and the number that fails.
- A conformance row that asserts a block needs a control that shows the same probe working with the sandbox off.
- A new dependency needs a reason in the pull request. Never weaken a setting in `pnpm-workspace.yaml`.
- Check a box in the same pull request that did the work, and put the evidence in the pull request body.
- Set `Status:` in the ticket to `in-progress` when you start it and to `done` when its pull request is ready for review.

When the spec, the architecture, and the decision records do not answer a question, do one of two things. If a run can answer it, build a throwaway prototype under `spikes/` and let the result decide. If only judgment can answer it, take the conservative choice, write a decision record in `docs/adr/`, and continue. Ask the maintainer only about product calls, which are scope, names, spending, and external accounts.

## Check the machine first

- `node --version` prints 26 or later.
- `node -e "console.log(typeof require('node:sqlite').DatabaseSync.prototype.setAuthorizer, typeof require('node:module').stripTypeScriptTypes)"` prints `function function`.
- `pnpm --version` prints 11 or later.
- `docker run --rm hello-world` succeeds.
- `gh auth status` shows a signed-in account that can open pull requests here.

If the machine cannot run containers, stop and tell the maintainer. Most tickets need them for their live check.

## Tickets

| Ticket | Delivers | Blocked by | Touches |
|---|---|---|---|
| 01 | A workspace that installs, checks, and runs in CI | None | root config, `packages/protocol`, `.github` |
| 02 | Linux numbers for the spike, and the choice of the second boundary around workerd | None | `spikes/`, `docs/adr`, `docs/architecture.md` |
| 03 | A workspace, a bundle, and an app, stored through an audited API | 01 | `packages/protocol`, `kernel`, `cli` |
| 04 | A container app that uses a granted capability | 03 | `packages/protocol`, `kernel`, `driver-container`, `guest`, `conformance`, `cli` |
| 05 | A hostile guest that hurts only itself | 04 | `packages/protocol`, `kernel`, `driver-container`, `conformance` |
| 06 | The same app in an isolate | 02, 05 | `packages/driver-isolate`, `guest`, `conformance` |
| 07 | Durable state for each app | 04 | `packages/kernel`, `conformance` |
| 08 | Sign-in with the identity provider of the organization | 04 | `packages/kernel`, `cli` |
| 09 | A write that waits for a person | 07, 08 | `packages/kernel`, `cli` |
| 10 | Admin policy and an audit log that can be checked | 08 | `packages/kernel`, `cli` |
| 11 | One command that starts everything and proves the milestone | 05, 06, 07, 09, 10 | root config, `docs`, `README.md` |

The **Blocked by** lines say what each ticket needs. They matter again once the stack is merged and several people or agents work side by side. Until then the number order decides.

## Perf budgets

Run `bash scripts/kernel-spine/11-benchmark.sh` after `pnpm install` to measure both drivers. The baseline below is one [GitHub Actions benchmark run](https://github.com/HugoCL/ag-os/actions/runs/46246783226/job/141295621958) on Ubuntu 24.04 with runc and Node 26.13.1. Ranges are the minimum and maximum sample, not the variation across CI runs. Ceilings allow for runner and Docker scheduling variation. The benchmark fails at or above the ceiling.

| Metric | CI result | Samples | Range | Timed work | Ceiling |
|---|---:|---:|---:|---|---:|
| Kernel `dispatch` for a `kv` read, median, container / isolate | 0.082 / 0.085 ms | 5,000 each | 0.074–10.486 / 0.074–17.405 ms | In-process lookup, authorization, and audit transaction. No guest channel. | 0.25 ms |
| Container capability call, median | 0.721 ms | 500 | 0.460–3.792 ms | An invocation and one audited `kv` read over the container stdio channel. | 2 ms |
| Isolate capability call, median | 1.751 ms | 500 | 1.437–5.136 ms | An invocation and one audited `kv` read through the workerd supervisor and relay. | 4 ms |
| Container cold start, median | 156.130 ms | 10 | 144.697–176.375 ms | Docker container start, guest load, and first successful ping. Images are already built. | 500 ms |
| Isolate cold start in a running workspace, median | 9.771 ms | 20 | 9.343–10.668 ms | Worker load and first successful ping. The workspace boundary and workerd process are already running. | 30 ms |
| Kernel health under guest load, highest workload p95 | 2.165 ms | 40 per workload | 0.291–2.586 ms | Loopback `/health` with a busy loop, memory balloon, or call flood in either runtime, plus a container output flood. The highest p95 was for the container call flood. | 10 ms |
| `SELECT 1` through the `sqlite` capability, median, container / isolate | 1.120 / 2.127 ms | 500 each | 0.845–4.501 / 1.840–5.615 ms | Guest channel, SQLite worker round trip, and audited result. | 4 ms |

## Prototype evidence

The spike is in `spikes/runtime/`. Its `README.md` has the results. In short, one driver interface ran the same app in a workerd isolate and in a Docker container. The escape suite passed with 38 rows for workerd and 46 rows for Docker, with no failure. Two reviews by a second model are in `.audit/`.

The spike did not prove these, and the tickets that settle them are named.

| Not proven | Ticket |
|---|---|
| Linux hosts | 02 |
| A second boundary around workerd, and a runtime stronger than runc | 02 |
| Limits on the CPU and memory of one isolate | 02 |
| Hostile traffic on the channel, and exhaustion of host resources | 05 |
| Authentication of the channel between the kernel and workerd | 06 |
| A guest that is not JavaScript | Not in this spec |

## Risks

| Risk | Where it lands | What to watch |
|---|---|---|
| workerd in a container is slow to start or cannot reach the kernel | 02, 06 | If no variant passes the suite, stop ticket 06 and tell the maintainer. The container driver alone still meets most of the milestone. |
| One guest stops the kernel | 05, 07 | The health budget. Nothing that a guest controls may run on the main thread of the kernel without a limit. |
| The ticket for the first container app grows too large | 04 | Keep every layer as thin as its boxes allow. Move anything a box does not need to a later ticket. |
| An escape from workerd reaches every app of one workspace | 06 | This is the stated limit of the isolate runtime. The container runtime keeps two apps apart. |
| OIDC details go wrong | 08 | Use a maintained library for the protocol. Write the negative tests first. |
| Scope drifts toward everything Cloudflare OS has | all | The agent, the model gateway, connectors, sharing, blueprints, workflows, and the web shell are not in this spec. |
