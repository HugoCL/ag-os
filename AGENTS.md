# ag-os

ag-os is one place to work with agents, generative apps, and artifacts. It deploys in closed environments, personal or enterprise. It takes its security model and its app model from Cloudflare OS, and it does not depend on workerd alone.

The product code lives in `packages/`. The repository also holds the architecture, decision records, prototypes under `spikes/`, feature tickets under `.scratch/`, and the skills that agents use to work here.

## Start here

1. Find the feature directory under `.scratch/` that still has open tickets. Every ticket in `.scratch/kernel-spine/` is done, and open work is in `.scratch/chat-shell/`.
2. Read that feature's `spec.md`. It lists the landing order, scope, and verification rules.
3. Take the lowest numbered ticket in its `issues/` directory whose `Status:` is not `done`.
4. Follow the phase table below.

| Read | For |
|---|---|
| `GLOSSARY.md` | The words. Use them in code, tickets, and docs. |
| `docs/architecture.md` | The design of the kernel and its drivers. |
| `docs/adr/` | The decisions and what was rejected. |
| `spikes/runtime/README.md` | What the prototype proved and what it did not. |
| `docs/cloudflare-os.md` | What Cloudflare OS does and where to read it in its source. |
| `docs/skills.md` | The skill catalog and its limits. |

## Commands

Node 26 or later and pnpm 11 or later. Use pnpm, never npm.

| Command | What it does |
|---|---|
| `pnpm install` | Installs the root tooling and `packages/*`. The hardened pnpm settings are in `pnpm-workspace.yaml`. |
| `pnpm skills:check` | Validates skill names and frontmatter, the lock, content hashes, and that `docs/skills.md` is fresh. A vendored skill that was edited by hand fails. |
| `pnpm skills:sync [ids] [--update]` | Installs or refreshes vendored skills from `scripts/skills/sources.json` and regenerates `docs/skills.md`. |
| `pnpm skills:link` | Claude Code only. Links `.agents/skills` into `.claude/skills`, which is ignored by git. |
| `pnpm check` | Lint, types, Shell build, tests, and the skill check. CI runs it on every pull request. |

Platform notes for `pnpm check` and `pnpm test`:

- App SQLite workers (`packages/kernel/src/sqlite.ts`, ADR 0010) apply a 256 MiB data limit with `ulimit -d`, which macOS rejects. App `sqlite` state and its tests need a Linux host today.
- The isolate driver (`packages/driver-isolate/src/driver.ts`, ADR 0005) copies the host's `workerd` binary into a Linux container image, so it needs a Linux host of the same architecture.
- `Store` refuses new bundles and writes that add app data when the data volume has less than 10% free space. Disk-backed tests in `pnpm test` fail on a volume with less than 10% free.
- On macOS, `pnpm lint`, `pnpm typecheck`, `pnpm --filter @ag-os/shell build`, and `pnpm skills:check` run without those runtime paths.

The prototype in `spikes/runtime/` is its own pnpm project. Its `README.md` has its commands.

## Rules

- No merge, deploy, or publish without a person. Open the pull request and stop.
- Do not weaken a setting in `pnpm-workspace.yaml`. If pnpm refuses a version because it is too new, pin the newest version that is at least three days old. If pnpm refuses a build script, allow that one package there with a comment that says why.
- Do not edit vendored skills in `.agents/`, `skills-lock.json`, or `licenses/` by hand. Change `scripts/skills/sources.json`, then run `pnpm skills:sync`. The first-party skills `git-conventions`, `harness-map`, and `subagent-routing` are edited in place.
- Commits, branches, and pull request bodies follow `$git-conventions`. Open one pull request per ticket with `$file-pr`.
- Name features and components in English. Write interface text in Spanish.
- A change to the kernel, a driver, the guest protocol, or a resource type needs a conformance row or a unit test that fails without the change. A row that asserts a block needs a control, which is the same probe working with the sandbox off.
- A new dependency needs a reason in its pull request.
- A decision that the documents do not cover goes into a new record in `docs/adr/`. A new term goes into `GLOSSARY.md`.
- Do not turn code under `spikes/` into product code. Read it, then write the product code against `docs/architecture.md`.
- Subagents and model choices follow `$subagent-routing`. When a skill names a tool you do not have, use `$harness-map`.

## Tickets

Tickets are committed Markdown, so that every agent and person sees the same state. A feature has `.scratch/<feature>/spec.md` and one file per ticket in `.scratch/<feature>/issues/`. `$to-tickets` writes them and mirrors each one to the tracker. The conventions are in `docs/agents/issue-tracker.md`. Do not add `.scratch/` to `.gitignore`.

## Phase to skill

| Phase | Skills |
|---|---|
| Plan | `$how` to understand existing code, `$architect` for a design that crosses a function boundary, `$interrogate` for a contested design |
| Tickets | `$to-tickets` |
| Implement | `$poteto-mode` with its Feature playbook, `$tdd`, `$ponytail` |
| Prototype | `$poteto-mode` with its Prototype playbook, in a directory under `spikes/` |
| Measure | `$benchmark-checklist` before you report a number |
| Verify | `$control-cli` for the `agos` command line, `$control-ui` for the Shell web interface |
| Write | `$technical-writing` and `$unslop` for docs, tickets, commit messages, and pull request bodies |
| Before review | `$deslop`, then `$make-pr-easy-to-review` |
| Review | `$thermo-nuclear-code-quality-review` for maintainability, `$ponytail-review` for the change, with seats and models from `$subagent-routing` |
| Pull request | `$git-conventions`, `$file-pr`, `$babysit-pr`. `$full-stop` runs review, filing, and babysitting and stops with the pull request ready |
| Long or unattended work | `$show-me-your-work` for the decision log |
| Hand off | The giver runs the Pause safely playbook of `$poteto-mode`. The receiver runs `$takeover` |

## Harnesses

- Devin, Codex, Cursor, T3 Code, and Gemini read `.agents/skills` directly.
- Claude Code needs `pnpm skills:link` once.
- Tool names differ between harnesses. `$harness-map` has the table.
- Most skills that came from pstack set `disable-model-invocation: true`, a Claude Code key that stops the model from invoking the skill on its own. When this file names a skill that your harness does not offer, open `.agents/skills/<name>/SKILL.md` and follow it.
