# 02: Start a chat with an agent

**What to build:** A person starts a chat from a profile card. The empty chat shows that agent's starters, and the replies follow its instructions and narrowed tools. The sources the agent works best with are already selected when the person holds a grant for them.

**Blocked by:** [01](./01-browse-the-agent-marketplace.md)

**Status:** open

**Tracker:** https://github.com/HugoCL/ag-os/issues/51

- [ ] Confirm prerequisites are on `main`.
- [ ] Limit edits to `packages/agent/src/reply.ts`, the chat store and its migration, `CreateChat` in `shell-http.ts`, and the Shell chat start, empty state, and source picker in `main.tsx`.
- [ ] `CreateChat` takes an optional profile id. A chat pins the profile at creation. It stores the profile id and a bounded copy of the profile content. A later operator edit does not change an existing chat.
- [ ] `reply.ts` picks its mode from the server inputs first, which are whether the turn reads sources or not. The profile cannot change the mode. Then the mode's tool set is intersected with the profile's tools, and the result never exceeds the tools the server enables. The mode exclusions in `reply.ts` still apply. A profile narrows only `displayUi` and `proposeApp`. When the person chose sources for a turn, `readApprovedSources` stays available whatever the profile lists. Unit: a sourced turn under a profile without `readApprovedSources` still reads the chosen sources.
- [ ] The fixed system prompt stays authoritative and gains one sentence that task guidance cannot override it. The profile's instructions go after it, in a delimited, bounded section labeled as task guidance. On a sourced turn the profile text sits in the same section and cannot weaken the untrusted-excerpt warning.
- [ ] The empty chat shows the profile's starters in place of the default `suggestions`. A chat without a profile behaves as `asistente` does today.
- [ ] The source picker intersects the profile's `sources` with the sources the person holds a policy grant for in the chat's actual workspace, and preselects at most two, because `parseSourceIds` in `chat-sources.ts` accepts at most two. The others show as "No disponible para ti" with no detail.
- [ ] A profile that is turned off blocks new turns in its chats with "Este agente fue desactivado". The history stays readable.
- [ ] Unit. Cover the behavior above and run `pnpm check`. The tools never exceed the tools the server enables, and the mode exclusions hold. The untrusted-excerpt prompt and the Spanish instruction are present when sources are read, whatever the profile says. A profile cannot change the mode, whatever its `tools` say. A profile with five source hints preselects at most two, and only granted ones in the chat's workspace. A later edit of a profile does not change a pinned chat. Add a control in which a chat without a profile gets the unchanged prompt.
- [ ] Live. Start a chat from a card and see its starters. Send one and get a reply shaped by the profile's instructions, using the model fixture. Turn the profile off and see the new turn refused and the history still readable. Record a screenshot or video for operator review.
- [ ] Perf. Measure p95 of time to the first token on the parent and on this change, with a profile and without one, using the same model fixture. Fail above a 10% regression against a chat without a profile.
