# 02: Start a chat with an agent

**What to build:** A person starts a chat from a profile card. The empty chat shows that agent's starters, and the replies follow its instructions and narrowed tools. The sources the agent works best with are already selected when the person holds a grant for them.

**Blocked by:** [01](./01-browse-the-agent-marketplace.md)

**Status:** in-progress

**Tracker:** https://github.com/HugoCL/ag-os/issues/51

- [ ] Confirm prerequisites are on `main`.
- [ ] Limit edits to `packages/agent/src/reply.ts`, the chat store and its migration, `CreateChat` in `shell-http.ts`, and the Shell chat start, empty state, and source picker in `main.tsx`.
- [x] `CreateChat` takes an optional profile id. A chat pins the profile at creation. It stores the profile id and a bounded copy of the profile content. A later operator edit does not change an existing chat.
- [x] `reply.ts` picks its mode from the server inputs first, which are whether the turn reads sources or not. The profile cannot change the mode. Then the mode's tool set is intersected with the profile's tools, and the result never exceeds the tools the server enables. The mode exclusions in `reply.ts` still apply. A profile narrows only `displayUi` and `proposeApp`. When the person chose sources for a turn, `readApprovedSources` stays available whatever the profile lists. Unit: a sourced turn under a profile without `readApprovedSources` still reads the chosen sources.
- [x] The fixed system prompt stays authoritative and gains one sentence that task guidance cannot override it. The profile's instructions go after it, in a delimited, bounded section labeled as task guidance. On a sourced turn the profile text sits in the same section and cannot weaken the untrusted-excerpt warning.
- [x] The empty chat shows the profile's starters in place of the default `suggestions`. A chat without a profile behaves as `asistente` does today.
- [x] The source picker intersects the profile's `sources` with the sources the person holds a policy grant for in the chat's actual workspace, and preselects at most two, because `parseSourceIds` in `chat-sources.ts` accepts at most two. The others show as "No disponible para ti" with no detail.
- [x] A profile that is turned off blocks new turns in its chats with "Este agente fue desactivado". The history stays readable.
- [ ] Unit. Cover the behavior above and run `pnpm check`. The tools never exceed the tools the server enables, and the mode exclusions hold. The untrusted-excerpt prompt and the Spanish instruction are present when sources are read, whatever the profile says. A profile cannot change the mode, whatever its `tools` say. A profile with five source hints preselects at most two, and only granted ones in the chat's workspace. A later edit of a profile does not change a pinned chat. Add a control in which a chat without a profile gets the unchanged prompt.
- [x] Live. Start a chat from a card and see its starters. Send one and get a reply shaped by the profile's instructions, using the model fixture. Turn the profile off and see the new turn refused and the history still readable. Record a screenshot or video for operator review.
- [x] Perf. Measure p95 of time to the first token on the parent and on this change, with a profile and without one, using the same model fixture. Fail above a 10% regression against a chat without a profile.

Progress on 2026-11-29:

- Prerequisites stay open. Ticket 01 (`feat/agent-marketplace`) is not merged, and this branch builds on it.
- Limit edits stays open. Besides the listed files, the change touches `Store.isAgentProfileOff` in `store.ts`, a branch in the model fixture `test-model.ts`, the card button in `agents.tsx` and `agents.css`, the unavailable rows in `SourcePicker` in `source-parts.tsx`, and the chat detail and message routes in `shell-http.ts`.
- The pinned copy is one `chat.agent_profile` JSON column holding the id, version, name, instructions, tools, sources, and starters, with a 16,384 character `CHECK`. Summary and app starters are not copied.
- "Turned off" means the org policy switch. A pinned chat whose operator file was removed keeps working from its pinned copy.
- The schema caps `sources` at 4, so the five-hint case is a unit test of `chatAgent` directly.
- Unit is open. The new tests in `reply.test.ts`, `agent-profiles.test.ts`, and `organization.test.ts` pass on macOS. `pnpm check` runs on Linux CI.
- Live is done. The orchestrator drove the Shell in a browser on 2026-11-30: the Listas card opened its chat with three starters, a starter got a reply ending "con las indicaciones del agente.", turning `listas` off kept the history and showed "Este agente fue desactivado." with Enviar disabled, and the Inventario card preselected Norte and Sur with one "No disponible para ti" row. Screenshots are in the PR.
- A card click creates the chat at once, so a click that sends nothing leaves an empty chat in the rail. Hint sources are preselected only while the chat has no turns. A refused turn returns 403, so the Shell puts the unsent prompt back in the composer.
- Perf: p95 time to first token, 30 requests after 10 warm-ups, model fixture at 1 ms per chunk, so the number is bounded by loopback HTTP and one SQLite turn transaction. With a profile and without one in the same process, interleaved, over six rounds: 2.67 to 5.66 ms against 2.80 to 9.42 ms, never above the no-profile arm, so the 10% rule holds. Head without a profile against the parent under the same single-arm load, three alternating rounds: 2.55 to 2.68 ms against 2.53 to 3.11 ms, p50 2.41 to 2.43 ms against 2.41 to 2.62 ms. The added per-turn cost is one `agent_profile` read.
