# 02: Start a chat with an agent

**What to build:** A person starts a chat from a profile card. The empty chat shows that agent's starters, and the replies follow its instructions and narrowed tools. The sources the agent works best with are already selected when the person holds a grant for them.

**Blocked by:** [01](./01-browse-the-agent-marketplace.md)

**Status:** blocked

- [ ] Confirm prerequisites are on `main`.
- [ ] Limit edits to `packages/agent/src/reply.ts`, the chat store and its migration, `CreateChat` in `shell-http.ts`, and the Shell chat start, empty state, and source picker in `main.tsx`.
- [ ] `CreateChat` takes an optional profile id. A chat pins the profile at creation. It stores the profile id and a bounded copy of the profile content. A later operator edit does not change an existing chat.
- [ ] Replies append the profile's instructions after the fixed system prompt. The tools are the profile's tools intersected with the tools the server enables. The mode exclusions in `reply.ts` still apply.
- [ ] The empty chat shows the profile's starters in place of the default `suggestions`. A chat without a profile behaves as `asistente` does today.
- [ ] The source picker preselects the profile's `sources` that the person holds a policy grant for. The others show as "No disponible para ti" with no detail.
- [ ] A profile that is turned off blocks new turns in its chats with "Este agente fue desactivado". The history stays readable.
- [ ] Unit. Cover the behavior above and run `pnpm check`. The tools never exceed the tools the server enables, and the mode exclusions hold. The untrusted-excerpt prompt and the Spanish instruction are present when sources are read, whatever the profile says. A later edit of a profile does not change a pinned chat. Add a control in which a chat without a profile gets the unchanged prompt.
- [ ] Live. Start a chat from a card and see its starters. Send one and get a reply shaped by the profile's instructions, using the model fixture. Turn the profile off and see the new turn refused and the history still readable. Record a screenshot or video for operator review.
- [ ] Perf. Measure p95 of time to the first token on the parent and on this change, with a profile and without one, using the same model fixture. Fail above a 10% regression against a chat without a profile.
