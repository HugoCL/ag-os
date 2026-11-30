# 09: Extend the generative UI catalog

**What to build:** The assistant can answer with headline figures, a small table, a one-series chart, a plan with steps, or a question with a few options. The person sees them as blocks. Choosing an option sends it as their next message.

**Blocked by:** [06](./06-show-generated-views-and-drafts.md), and a decision record that extends [ADR 0015](../../../docs/adr/0015-generative-ui-catalog.md)

**Status:** open

This ticket needs a person's decision before an agent starts. The prototype draws the five blocks. It does not define their schema, their bounds, or whether a `choice` may exist at all in a catalog that today is read-only.

- [ ] Write the decision record first: catalog version 2, the fields and bounds of `stat`, `table`, `chart`, `steps` and `choice`, and how a choice returns to the chat. Get it accepted.
- [ ] Confirm prerequisites are on `main`.
- [ ] Extend the catalog schema with the accepted kinds and bounds. Unknown versions, kinds and fields are still rejected. Version 1 payloads still render.
- [ ] Add `StatBlock`, `TableBlock`, `ChartBlock`, `StepsBlock` and `ChoiceBlock` to `ui/` following the prototype, as far as the record allows.
- [ ] Every value in a chart or a figure is written out as text. Nothing depends on colour or on hovering.
- [ ] A choice runs nothing. It becomes an ordinary user message through the existing chat path, then locks and says it was sent. The model cannot attach a URL or an action to an option.
- [ ] Unit and integration. Cover accepted and refused payloads for each kind at its bounds. Run `pnpm check`.
- [ ] Live. With the local model endpoint, capture each block in chat and one refused payload.
