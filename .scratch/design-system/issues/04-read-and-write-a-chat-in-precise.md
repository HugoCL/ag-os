# 04: Read and write a chat in Precise

**What to build:** A person starts a chat from a two-tone question and a short list of prompts, writes in a floating composer, and reads a reply whose Markdown is rendered: lists, tables, code and links.

**Blocked by:** [03](./03-frame-the-shell-in-one-panel.md)

**Status:** ready-for-agent

- [ ] Confirm prerequisites are on `main`.
- [ ] Add to `ui/`, following the prototype: `Conversation`, `ConversationEmptyState`, `Suggestions`, `Message`, `MessageContent`, `MessageParts`, `Response`, `CodeBlock`, `PromptInput`, `TurnBadge`, `Actions`, `Loader` and `Shimmer`. Replace `message.tsx`.
- [ ] The empty chat shows the question in `text-display` with its last word in ink, and the existing suggested prompts as ruled rows. They disappear once the chat has a turn.
- [ ] The user's message is a bubble on the right with one squared corner. The assistant's reply has no bubble, sits under the agent avatar and a label, and shows the turn state for every state but completed.
- [ ] `PromptInput` is driven by `useChat`'s `status`. Enter sends, Shift+Enter breaks the line, IME composition is respected, the 2000 character limit holds, and the send button becomes **Detener** while busy without moving focus. The notice line, retry and the source picker keep working.
- [ ] `Response` renders paragraphs, headings, lists, quotes, pipe tables, fenced code, inline code, bold, italic and `http` or `https` links. Everything else in model text, including HTML and other URL schemes, stays literal text. An unclosed code fence mid-stream renders as code.
- [ ] The user's own text is never parsed.
- [ ] Completion and errors are still announced once, not per streamed token.
- [ ] Unit. Cover `Response` with hostile input: tags, event handlers, `javascript:` links, nested and unclosed Markdown. A test must fail if any of them becomes an element or an attribute. Cover the composer's key handling and busy state. Run `pnpm check`.
- [ ] Live. Send a prompt, stop a reply, retry, and read a reply with a table and a code block. Record the empty chat and a full chat at desktop and narrow widths, in light and dark.
- [ ] Perf. Record p95 first contentful paint for the chat with a cold cache and compare with the parent build. Fail above a 20% regression.
