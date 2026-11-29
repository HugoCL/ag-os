# 11: Start everything with one command and prove the milestone

**What to build:** A person with a clean Linux machine and Docker starts ag-os with one command and runs one script that proves every line of "Done means" in `spec.md`. The script runs with outbound network traffic blocked, to show that ag-os works in a closed environment. A reader of the repository learns from `README.md` what ag-os is, what works today, and how to try it.

**Blocked by:** 05, 06, 07, 09, 10

**Status:** ready-for-agent

- [ ] One documented command starts the kernel and a test identity provider.
- [ ] A milestone script runs every line of "Done means" in `spec.md` and prints one result per line. It exits with an error if any line fails.
- [ ] The script passes with outbound traffic blocked for the kernel, the drivers, and the apps. The pull request says how the block is made and shows a control where an outbound request fails.
- [ ] A CI job runs the milestone script on every pull request.
- [ ] `README.md` says what ag-os is, what this milestone does and does not do, and how to run it. It lists every environment variable that the kernel reads.
- [ ] The perf budgets in `spec.md` are replaced by numbers measured on CI, each with its run count, its range, and what bounds it.
- [ ] Every ticket of this spec has the status `done`.
- [ ] Unit. `pnpm check` is green.
- [ ] Live. The output of the milestone script is in the pull request.
- [ ] Perf. One run reports every metric of the budget table in `spec.md`.

## Decisions already made

- The milestone has no agent, no model gateway, and no web interface. Those are the next spec.
- Packaging for a cluster is not in this spec. One machine is enough to prove the milestone.
