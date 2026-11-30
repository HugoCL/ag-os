# 06: Show generated views and app drafts

**What to build:** When the assistant returns a summary and a checklist, a person sees them as Precise blocks in the chat. An app draft opens in a second panel beside the chat, marked **Borrador**, with the decision in its footer.

**Blocked by:** [04](./04-read-and-write-a-chat-in-precise.md)

**Status:** ready-for-agent

- [ ] Confirm prerequisites are on `main`.
- [ ] Add `UiSurface`, `SummaryBlock`, `ChecklistBlock` and `Artifact` to `ui/` following the prototype. Replace `ui-surface.tsx`. Keep one renderer for the transcript, the draft preview and a running app.
- [ ] The catalog stays at version 1. Validation, bounds and the refusal message are unchanged. Do not add block kinds.
- [ ] A read-only checklist shows an empty hairline box per row. In a running app the rows are real checkboxes driven by app state.
- [ ] The draft panel is an `Artifact` with a `signal` **Borrador** badge, the line "Solo lectura. No se ha creado ninguna app.", and **Crear app** and **Cancelar borrador** in its footer. At 900px and below it replaces the chat and offers a way back.
- [ ] The read-only app preview dialog uses `Dialog`.
- [ ] Unit. Cover both block kinds, the refusal for an unknown kind, and the read-only against live checklist. Run `pnpm check`.
- [ ] Live. With `AGOS_MODEL_TOOLS=display-ui`, capture a generated view in chat, a draft beside the chat, the draft on a narrow screen, and a refused payload.
