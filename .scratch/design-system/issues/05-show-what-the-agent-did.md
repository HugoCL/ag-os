# 05: Show what the agent did

**What to build:** Under a reply, a person sees what the agent did as a quiet trace: a line for its reasoning, a line for each tool call with its state, and the sources it read. Each line opens to show detail.

**Blocked by:** [04](./04-read-and-write-a-chat-in-precise.md)

**Status:** ready-for-agent

- [ ] Confirm prerequisites are on `main`.
- [ ] Add `Reasoning`, `Tool` and `Sources` to `ui/` following the prototype, on one shared disclosure. Collapsed, each is a single line with no box. Open, its content hangs from a vertical hairline.
- [ ] `MessageParts` renders `reasoning` parts with `Reasoning` and tool parts other than `displayUi` with `Tool`. A tool's state shows as a dot and a Spanish word: Preparando, En curso, Completada, Error, Denegada.
- [ ] `Tool` shows only what the stream already sends to the browser. Do not widen what the server exposes: no raw connector payloads, no credentials.
- [ ] The existing source citations render with `Sources`. Approved sources show by label, a failed source shows as a sentence, and creating a draft from selected rows keeps working.
- [ ] A reply with no reasoning, tools or sources looks exactly as it does after 04.
- [ ] Unit. Cover each tool state, an errored tool opening by default, and the disclosure's `aria-expanded`. Run `pnpm check`.
- [ ] Live. With the local model endpoint and two approved sources, ask a question that reads both. Record the trace closed and open, in light and dark.
