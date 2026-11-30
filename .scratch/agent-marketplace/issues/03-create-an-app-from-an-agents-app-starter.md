# 03: Create an app from an agent's App starter

**What to build:** A person picks an App starter on an agent's card and sees the **App en borrador** preview. They confirm, and the checklist app runs.

**Blocked by:** [01](./01-browse-the-agent-marketplace.md)

**Status:** open

**Tracker:** https://github.com/HugoCL/ag-os/issues/52

- [ ] Confirm prerequisites are on `main`.
- [ ] Limit edits to the Shell **Agentes** view and the draft preview in `main.tsx` and `apps.tsx`, and the draft creation in `app-drafts.ts` and the routes in `shell-http.ts`. Add no new way to create an App.
- [ ] Choosing an App starter without an open chat makes the server resolve the enabled profile and the starter by id. It then creates or reuses an owned, source-free chat through the existing chat path and creates the draft there. A profile that is turned off, or an unknown starter id, creates neither a chat nor a draft. Confirmation stays on the existing draft path.
- [ ] An App starter is an AppSpec that the existing `AppSpec` schema validates. Choosing it opens the draft preview and creates no App.
- [ ] Confirming goes through the existing kernel path. A repeated confirmation creates one App.
- [ ] Unit. Cover the behavior above and run `pnpm check`. An invalid starter does not open a preview. The starter's chat is owned by the caller and has no source requirement, and a second choice reuses it. Choosing a starter creates no App until the person confirms. Add a control in which the confirmed starter creates one App.
- [ ] Live. Create a checklist app from a starter, confirm it, and check off an item. Record a screenshot or video for operator review.
- [ ] Perf. Measure p95 of opening the preview from a starter against opening it from a brief, with the same spec. Fail on a regression of more than 20%. Keep confirmation to first app read within the 300 ms budget of [chat-shell ticket 05](../../chat-shell/issues/05-create-an-app-from-a-brief.md).
