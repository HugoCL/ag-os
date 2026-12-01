# 05: Show what the agent did

**What to build:** Under a reply, a person sees what the agent did as a quiet trace: a line for its reasoning, a line for each tool call with its state, and the sources it read. Each line opens to show detail.

**Blocked by:** [04](./04-read-and-write-a-chat-in-precise.md)

**Status:** done

- [x] Confirm prerequisites are on `main`. 04 merged as 88fe9a6.
- [x] Add `Reasoning`, `Tool` and `Sources` to `ui/` following the prototype, on one shared disclosure. Collapsed, each is a single line with no box. Open, its content hangs from a vertical hairline. They live in `ui/trace.tsx`. The disclosure's default follows the part until the person toggles it, so reasoning folds when it ends and a tool that fails after it is drawn opens.
- [x] `MessageParts` renders `reasoning` parts with `Reasoning` and tool parts other than `displayUi` with `Tool`. A tool's state shows as a dot and a Spanish word: Preparando, En curso, Completada, Error, Denegada. The server sends no reasoning today (`sendReasoning: false`), so `Reasoning` is proven with recorded parts, not live. `proposeApp` replies now show a `Tool` line too.
- [x] `Tool` shows only what the stream already sends to the browser. Do not widen what the server exposes: no raw connector payloads, no credentials. It shows the part's tool name and state. Detail comes only from an allow-list in the Shell (`tool-parts.tsx`): `proposeApp`'s title and items once the call completed and `appSpecSchema` accepts them, formatted with depth, entry and character caps. A failed call shows a fixed sentence, never `errorText`. Nothing on the server changed.
- [x] The existing source citations render with `Sources`. Approved sources show by label, a failed source shows as a sentence, and creating a draft from selected rows keeps working. A line with a failed source opens on its own.
- [x] A reply with no reasoning, tools or sources looks exactly as it does after 04. Pixel-identical to the parent build in 21 captures, and for a live `displayUi` reply.
- [x] Unit. Cover each tool state, an errored tool opening by default, and the disclosure's `aria-expanded`. Run `pnpm check`. `ui/trace.test.ts` and `ui/message.test.ts`; seven mutations turn them red. `pnpm check` needs Linux, so CI on the pull request is its evidence.
- [x] Live. With the local model endpoint and two approved sources, ask a question that reads both. Record the trace closed and open, in light and dark. The real kernel with the deterministic model and two HTTPS MCP fixtures, at 1280 and 390, ag-os and Andes.
