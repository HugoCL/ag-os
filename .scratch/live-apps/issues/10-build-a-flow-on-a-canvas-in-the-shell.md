# 10: Build a flow on a canvas in the Shell

**What to build:** The owner opens **Flujos** in the Shell, places triggers and steps on a canvas, connects them, and picks Apps and methods from lists, as in n8n. The owner runs the flow, follows each run step by step, approves waiting steps, and retries or drops a step whose result is unknown.

**Blocked by:** [08](./08-start-a-flow-on-a-schedule-or-a-change.md), [09](./09-branch-wait-and-ask-for-approval-in-a-flow.md)

**Status:** in-progress

**Tracker:** https://github.com/HugoCL/ag-os/issues/69

- [ ] Confirm prerequisites are on `main`.
- [ ] Limit edits to a new `packages/shell/src/flows.tsx`, `main.tsx`, `packages/shell/src/ui/`, and the flow routes in `packages/kernel/src/shell-http.ts`. Do not change the kernel's flow rules.
- [ ] UI work goes to the main thread when it runs Fable. Otherwise it goes to an Opus subagent, never to Sol, Sonnet, or Grok.
- [ ] Draw the canvas with SVG and the Precise primitives. If a graph library seems needed, stop and say why in the pull request, because a new dependency needs a reason.
- [ ] An `app.invoke` node lists the known methods of the App's template, such as `view`, `add`, and `toggle` for a checklist. For any other App, or a method that is not listed, the owner types the method name.
- [ ] The canvas edits a FlowSpec. The kernel validates it on save, and the Shell shows its errors in Spanish next to the node.
- [ ] Every node is reachable and movable from the keyboard. State is never shown by colour alone.
- [ ] The run history lists runs with their trigger, state, and time. A run shows each step with its state and its output, skipped steps included. Only the owner reaches these routes.
- [ ] A waiting approval shows **Aprobar** and **Rechazar**. An `unknown` step says "Este paso pudo haberse aplicado. Reintentarlo puede repetir su efecto." and shows **Reintentar** and **Descartar**.
- [ ] Unit. Cover the FlowSpec that the canvas builds for each node kind, the error display, and a non-owner refused by the routes, with a control in which the owner reaches them. Run `pnpm check`.
- [ ] Live. With `$control-ui`, build the flow of ticket 09 on the canvas, run it, approve it, and read its history. Record the canvas and the history at 1280px and 390px wide, in light and dark, for operator review.
- [ ] Perf. Record p95 first contentful paint of **Flujos** with a cold cache, and the p95 of the chat with a cold cache on the parent and on this change. Fail above a 20% regression for the chat.
