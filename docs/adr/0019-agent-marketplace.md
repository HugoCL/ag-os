# 0019. Start from an agent in the Agent marketplace

Status. Accepted on 2026-11-29 by the maintainer. The [agent marketplace feature](../../.scratch/agent-marketplace/spec.md) plans the work.

## Context

The Agent has one model from the environment, one fixed system prompt per mode, and three tools. A person who opens a chat gets the same assistant every time. `CreateChat` takes only a workspace and a title. The empty chat shows three fixed suggestions. A person who wants a checklist app or an answer from a source must know what to ask for.

Starting should be easier. A person should pick an agent made for a purpose, see how to begin, and reach a first app in a few steps.

## Decision

1. An **Agent profile** is a versioned, declarative description of how the Agent works for one purpose. It has no code. Its fields are below. The schema is strict, parsed at the boundary, and rejects unknown fields.

	| Field | Type and limit |
	|---|---|
	| `id` | A slug. |
	| `version` | An integer. |
	| `name` | Up to 40 characters. |
	| `summary` | Up to 160 characters. |
	| `instructions` | Up to 4,000 characters. |
	| `tools` | A subset of `displayUi`, `proposeApp`, and `readApprovedSources`. |
	| `sources` | Source ids that the profile works best with, up to 4. |
	| `starters` | Prompts, up to 4, each up to 200 characters. |
	| `appStarters` | Up to 4 AppSpecs. |
2. The **Agent marketplace** is the set of Agent profiles that one org can use. The Shell label is **Agentes**. The words avoid two existing terms, "catalog", which is the generative UI catalog, and "Blueprint", which is a shared app spec. An **App starter** is an AppSpec inside a profile.
3. Using a profile grants nothing.
	- The mode comes first. `reply.ts` picks its mode from server inputs, which are whether the turn reads sources or not. The profile cannot change the mode. The server then intersects the mode's tool set with the profile's `tools`.
	- The effective tools are therefore the profile's tools intersected with the tools the server enables and with the tools of the mode. `AGOS_MODEL_TOOLS` enables `displayUi` and `proposeApp`. The operator's source policy and the person's chosen sources enable `readApprovedSources`, as they do today. The mode exclusions in `packages/agent/src/reply.ts` still apply, so a source read still disables `proposeApp` and `displayUi`. A profile narrows only `displayUi` and `proposeApp`. When the person chose sources for a turn, `readApprovedSources` stays available whatever the profile lists, because the person's choice sets the mode.
	- The fixed safety instructions stay authoritative. They keep the Spanish instruction and the untrusted-excerpt warning. Profile instructions go in a delimited, bounded section labeled as task guidance, after the fixed prompt. The fixed prompt says that guidance cannot override it. On a sourced turn the profile text sits in the same section and cannot weaken the untrusted-excerpt warning.
	- `sources` only preselects sources that the person already holds a policy grant for in the chat's actual workspace. The turn parser accepts at most two source ids, so at most two are preselected. The others show as "No disponible para ti" with no detail.
	- An App starter opens an AppDraft preview. The person confirms through the existing kernel path. Choosing a profile creates no App.
	- Choosing an App starter without an open chat makes the server resolve the enabled profile and the starter by id. It then creates or reuses an owned, source-free chat through the existing chat path and creates the draft there. Confirmation stays on the existing draft path.
	- `GET /shell/api/agents` returns a projection for the caller. For `sources` it returns, per hint, only a label and `available: true` for sources the caller holds. It adds a count of unavailable hints with no ids and no labels.
4. In this plan the operator is the only publisher. That fits closed environments. Member publishing is a later feature, built only if needed.
	- Built-in profiles ship in `packages/agent/profiles/*.json`. One of them, `asistente`, reproduces today's behavior and is the default.
	- The operator adds profiles in a directory named by `AGOS_AGENT_PROFILES_DIR`. The server reads it with the same bounds and the same fail-closed parsing as `AGOS_MCP_POLICY_FILE`.
	- An org admin can turn a profile off through org policy. The change is audited.
5. A chat pins its profile at creation. The chat stores the profile id and a bounded copy of the profile content. A later operator edit does not change an existing chat. A profile that is turned off blocks new turns in its chats with "Este agente fue desactivado". The history stays readable.
6. The scope is honest. There is one app kind, `checklist`, and three tools. Profiles therefore differ by instructions, starters, source hints, and checklist starters. The marketplace gets richer as app kinds and connectors grow. Ticket 09 of the [design system feature](../../.scratch/design-system/issues/09-extend-the-generative-ui-catalog.md) extends the UI catalog. Member-published profiles are a later feature, built only if needed. Profile sharing, ratings, external registries, and importing instructions from an Agent Skills `SKILL.md` are out of scope. They are follow-ups.

## Supersedes

Nothing. The [Chat Shell spec](../../.scratch/chat-shell/spec.md) lists "an app marketplace" among what its milestone does not include. The Agent marketplace holds Agent profiles, not Apps, so that sentence stands.

## Alternatives rejected

- **Member-published profiles.** Any member could publish a profile for others to use. The operator is the only publisher in this plan, which fits closed environments. Member publishing is a later feature, built only if needed.

## Consequences

- A profile can only narrow the Agent. It cannot add a tool, a source, or a grant, and it cannot change the mode of a turn. The untrusted-excerpt warning still holds when sources are read, and profile text cannot override it.
- The kernel stores a pinned profile copy on each chat, which needs a migration. It also stores the org's turned-off profile ids in org policy.
- A new operator setting, `AGOS_AGENT_PROFILES_DIR`, joins `AGOS_MCP_POLICY_FILE`. A malformed file fails the load and no profile from that file is listed.
- Until app kinds grow, an App starter always makes a checklist. The marketplace helps a person start. It does not yet widen what the Agent can build.
- The Shell gains an **Agentes** view in the rail, a profile choice at chat creation, and starters in the empty chat instead of the fixed suggestions.
