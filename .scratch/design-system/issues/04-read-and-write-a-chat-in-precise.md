# 04: Read and write a chat in Precise

**What to build:** A person starts a chat from a two-tone question and a short list of prompts, writes in a floating composer, and reads a reply whose Markdown is rendered: lists, tables, code and links.

**Blocked by:** [03](./03-frame-the-shell-in-one-panel.md)

**Status:** done

- [x] Confirm prerequisites are on `main`. 03 merged as 2e89041.
- [x] Add to `ui/`, following the prototype: `Conversation`, `ConversationEmptyState`, `Suggestions`, `Message`, `MessageContent`, `MessageParts`, `Response`, `CodeBlock`, `PromptInput`, `TurnBadge`, `Actions`, `Loader` and `Shimmer`. Replace `message.tsx`. `message.tsx` is gone; the shared chat's copy uses the new `Message` and renders the assistant through `Response`. `MessageParts` renders text here and hands tool and data parts to `renderTool` and `renderData`, which keep today's `UiSurfacePart` and `SourceCitations` until 05 and 06.
- [x] The empty chat shows the question in `text-display` with its last word in ink, and the existing suggested prompts as ruled rows. They disappear once the chat has a turn. The question is an `h2`, because the bar's `h1` already names the chat; the denied and error screens follow the same rule.
- [x] The user's message is a bubble on the right with one squared corner. The assistant's reply has no bubble, sits under the agent avatar and a label, and shows the turn state for every state but completed. A completed reply also gets a **Copiar respuesta** action.
- [x] `PromptInput` is driven by `useChat`'s `status`. Enter sends, Shift+Enter breaks the line, IME composition is respected, the 2000 character limit holds, and the send button becomes **Detener** while busy without moving focus. The notice line, retry and the source picker keep working.
- [x] `Response` renders paragraphs, headings, lists, quotes, pipe tables, fenced code, inline code, bold, italic and `http` or `https` links. Everything else in model text, including HTML and other URL schemes, stays literal text. An unclosed code fence mid-stream renders as code.
- [x] The user's own text is never parsed.
- [x] Completion and errors are still announced once, not per streamed token.
- [x] Unit. Cover `Response` with hostile input: tags, event handlers, `javascript:` links, nested and unclosed Markdown. A test must fail if any of them becomes an element or an attribute. Cover the composer's key handling and busy state. Run `pnpm check`. `ui/markdown.test.ts` and `ui/prompt.test.ts`; three mutations of the guards turn the Markdown tests red. `pnpm check` needs Linux, so CI on the pull request is its evidence.
- [x] Live. Send a prompt, stop a reply, retry, and read a reply with a table and a code block. Record the empty chat and a full chat at desktop and narrow widths, in light and dark.
- [x] Perf. Record p95 first contentful paint for the chat with a cold cache and compare with the parent build. Fail above a 20% regression. Interleaved cold loads of a chat against the parent build (2e89041): localhost, 60 each, p95 52 ms to 56 ms (+7.7%, one 4 ms step of Chromium's FCP clock); Fast 4G, 20 each, p95 612 ms to 624 ms (+2.0%). The bundle grew by 10.8 KB of JS and 5.5 KB of CSS, about 14 ms at 9 Mbit/s.
