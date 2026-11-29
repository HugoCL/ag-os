# 01a: Render generative UI in chat and app previews

**What to build:** The assistant can return a summary and checklist in chat. The person can open the same content in a read-only app preview.

**Blocked by:** [01](./01-stream-the-first-chat-reply.md)

**Status:** done

- [x] Reuse the authenticated chat stream. Keep plain text replies and cancellation working.
- [x] Offer the tool only if the operator sets `AGOS_MODEL_TOOLS=display-ui`. Omit tools by default so text-only models still work.
- [x] Validate one versioned, bounded catalog schema. Use the same trusted renderer in chat and in the app preview. No generated code, arbitrary HTML, model-selected actions, or App creation.
- [x] Refuse unsupported payloads visibly without hiding ordinary reply text. Do not render partial tool arguments.
- [x] Unit and integration. Verify accepted and refused payloads and run `pnpm check`.
- [x] Live. Use the local model endpoint, the test issuer, and `AGOS_MODEL_TOOLS=display-ui`. Capture the checklist in chat, the read-only app preview, and a refused payload.
