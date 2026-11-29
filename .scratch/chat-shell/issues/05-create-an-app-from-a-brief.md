# 05: Create an app from a brief

**What to build:** A person describes a checklist in a blank chat or from **Crear app**. The Shell previews an **App en borrador**. The person confirms and can check off items in the running app.

**Blocked by:** [02](./02-keep-private-chat-history.md), [01a](./01a-render-generative-ui.md)

**Status:** ready-for-agent

**Tracker:** https://github.com/HugoCL/ag-os/issues/15

- [ ] Confirm prerequisites are on `main`.
- [ ] Limit edits to Agent draft adapter, kernel draft and bundle path, a trusted guest template, and the Shell draft and app panels.
- [ ] The model produces a bounded, versioned spec. The UI previews it without executing code. The kernel compiles it through a checked-in template only after the owner confirms.
- [ ] Reuse the trusted catalog renderer from 01a in the draft and running app views. Keep app state and mutation controls in the trusted template, outside model-generated catalog data.
- [ ] A repeated confirmation creates one App. The Bundle has no input transcript, data, or secrets. The guest uses only the required state methods; no general code or network access is added.
- [ ] The app runs in the existing container driver, persists checklist state, and is listed in **Apps**. Opening another user's draft or app is denied.
- [ ] Unit. Cover the behavior above and run `pnpm check`.
- [ ] Live. From a blank brief, preview and cancel one draft. Confirm another and check off an item. Restart the process and see it remains checked. Show a refusal for another member. Record a screenshot or video for operator review.
- [ ] Perf. Measure p95 confirmation to first successful app read with the local driver and a prebuilt image. Use the same trusted Bundle started directly through the kernel as the control. Fail above 300 ms additional p95.
