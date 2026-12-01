# 06: Show generated views and app drafts

**What to build:** When the assistant returns a summary and a checklist, a person sees them as Precise blocks in the chat. An app draft opens in a second panel beside the chat, marked **Borrador**, with the decision in its footer.

**Blocked by:** [04](./04-read-and-write-a-chat-in-precise.md)

**Status:** done

- [x] Confirm prerequisites are on `main`.
- [x] Add `UiSurface`, `SummaryBlock`, `ChecklistBlock` and `Artifact` to `ui/` following the prototype. Replace `ui-surface.tsx`. Keep one renderer for the transcript, the draft preview and a running app.
- [x] The catalog stays at version 1. Validation, bounds and the refusal message are unchanged. Do not add block kinds.
- [x] A read-only checklist shows an empty hairline box per row. In a running app the rows are real checkboxes driven by app state.
- [x] The draft panel is an `Artifact` with a `signal` **Borrador** badge, the line "Solo lectura. No se ha creado ninguna app.", and **Crear app** and **Cancelar borrador** in its footer. At 900px and below it replaces the chat and offers a way back.
- [x] The read-only app preview dialog uses `Dialog`.
- [x] Unit. Cover both block kinds, the refusal for an unknown kind, and the read-only against live checklist. Run `pnpm check`. (`pnpm check` needs Linux for app SQLite and the isolate driver; CI on the pull request runs it.)
- [x] Live. With `AGOS_MODEL_TOOLS=display-ui`, capture a generated view in chat, a draft beside the chat, the draft on a narrow screen, and a refused payload. (The live fixture sets `display-ui,app-draft`, because a draft needs `app-draft`. A running app cannot start on macOS, so its live checklist ran against stubbed app routes.)
