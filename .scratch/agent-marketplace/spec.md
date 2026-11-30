# Agent marketplace

Open **Agentes**, pick an agent made for one purpose, and start a chat that already knows how to begin. Start from the agent's checklist app when you want an app. The first marketplace is small and operator-published, and it grows as app kinds and connectors grow.

The decision is in [ADR 0019](../../docs/adr/0019-agent-marketplace.md). Read it before any ticket.

An **Agent profile** is a declarative description of how the Agent works. It has no code and grants nothing. The **Agent marketplace** is the set of profiles one org can use. An **App starter** is an AppSpec inside a profile.

## What to build, in landing order

| PR | Delivers | Waits for | Main files |
|---|---|---|---|
| [01](issues/01-browse-the-agent-marketplace.md) | Browse the profiles of the org in **Agentes** | Nothing | `packages/agent` profile schema and `profiles/*.json`, `packages/kernel/src/policy.ts`, `shell-http.ts`, `packages/shell/src/main.tsx` |
| [02](issues/02-start-a-chat-with-an-agent.md) | Start a chat with an agent and see its starters | 01 | `packages/agent/src/reply.ts`, `packages/kernel/src/chat-store.ts`, `migrations.ts`, `shell-http.ts`, `main.tsx` |
| [03](issues/03-create-an-app-from-an-agents-app-starter.md) | Create an app from an agent's App starter | 01 | `app-drafts.ts`, `shell-http.ts`, `apps.tsx`, `main.tsx` |

Start 01 from `main`. [ADR 0019](../../docs/adr/0019-agent-marketplace.md) is accepted. After 01, start 02 and 03 independently. Branch from updated `main` at each step. 02 registers a migration and 02 and 03 both change `main.tsx` and `shell-http.ts`, so the second to land may need a clean rebase.

Every PR changes a user flow. The operator reviews the screenshot or recording before it merges. Put the unit results, the live proof, and the performance comparison in the PR. Check the dependency boxes against merged work, not open PRs.

## Rules for every ticket

- A profile only narrows the Agent. It adds no tool, no source, and no grant, and it cannot change the mode of a turn. `reply.ts` picks the mode from server inputs first. Then the mode's tool set is intersected with the profile's tools. The effective tools never exceed the tools the server enables. `AGOS_MODEL_TOOLS` enables `displayUi` (`display-ui`) and `proposeApp` (`app-draft`). The operator's source policy and the person's chosen sources enable `readApprovedSources`, as they do today. The mode exclusions in `packages/agent/src/reply.ts` still apply. A profile narrows only `displayUi` and `proposeApp`. When the person chose sources for a turn, `readApprovedSources` stays available whatever the profile lists.
- The fixed safety instructions stay authoritative. Put profile instructions in a delimited, bounded section labeled as task guidance, after the fixed system prompt. The fixed prompt says that guidance cannot override it. Profile text cannot remove the untrusted-excerpt warning or the Spanish instruction, and on a sourced turn it cannot weaken the warning.
- Intersect a profile's source hints with the sources the person holds a grant for in the chat's actual workspace, and preselect at most two, because the turn parser accepts at most two.
- `GET /shell/api/agents` returns a projection for the caller. For each source hint it returns only a label and `available: true` for a source the caller holds, plus a count of unavailable hints with no ids and no labels.
- Parse every profile at the boundary with a strict schema. Reject unknown fields and values over the limits. A malformed operator file fails closed and no profile from that file is listed.
- Show a source the person has no policy grant for as "No disponible para ti", with no other detail.
- Choosing a profile creates no App. An App starter opens an **App en borrador** preview, and the person confirms through the existing kernel path. With no open chat, the server resolves the enabled profile and the starter by id, creates or reuses an owned, source-free chat through the existing chat path, and creates the draft there.
- Add a migration by appending an entry to the `migrations` array in `packages/kernel/src/migrations.ts`. Do not edit an earlier entry.
- A change to the kernel or the Agent needs a unit test that fails without the change.
- Interface text is Spanish. Names of features and components are English. The marketplace label is **Agentes**.
- UI work in the Shell goes to the main thread when it runs Fable. Otherwise it goes to an Opus subagent, never to Sol, Sonnet, or Grok. Use the Precise primitives in `packages/shell/src/ui/` where they exist.

## Verification

- **Unit.** `pnpm check` on a Linux host. One test file runs with `node --test packages/kernel/src/<file>.test.ts`.
- **Live.** Use `$control-ui` against a running Shell with the test issuer and the deterministic model endpoint in `packages/kernel/src/test-model.ts`. Capture success and a meaningful denial.
- **Perf.** Measure the parent before the change on the same machine. Use the same fixture data, warm-up, and 30 measured requests for each p95 comparison. Budgets are targets, not measured results.

## Not in this feature

- Member-published profiles. They are a later feature, built only if needed. In this feature the operator is the only publisher.
- Profile sharing, ratings, and external registries.
- Importing instructions from an Agent Skills `SKILL.md`.
- New app kinds, new tools, and new connectors. With one app kind, `checklist`, and three tools, profiles differ by instructions, starters, source hints, and checklist starters. [Design system ticket 09](../design-system/issues/09-extend-the-generative-ui-catalog.md) extends the UI catalog.
