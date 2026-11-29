# 06: Build a mini app from sources

**What to build:** A person turns selected rows from a cited source into a working private checklist. The Shell shows the exact rows before confirmation.

**Blocked by:** [04](./04-answer-from-approved-mcp-sources.md), [05](./05-create-an-app-from-a-brief.md)

**Status:** ready-for-agent

**Tracker:** https://github.com/HugoCL/ag-os/issues/17

- [ ] Confirm prerequisites are on `main`.
- [ ] Limit edits to App draft intake, kernel source provenance and state seeding, and the Shell row selection and preview.
- [ ] The kernel validates every selection against the current user, chat, and eligible source result. It checks source access again before confirmation. The model cannot supply authoritative row IDs or manufacture a citation.
- [ ] Only accepted bounded rows seed app state. Provenance survives process restart and seed retries. Confirmation is idempotent. The App gets no live MCP binding.
- [ ] The Bundle stays data-free. The resulting app is marked private even after the original chat or connector is removed. Do not add share or export options for it.
- [ ] Unit. Cover the behavior above and run `pnpm check`.
- [ ] Live. Choose a subset from a fixture result and create an app. Show only those rows after a process restart. Try a fabricated or revoked result reference and show no app or seed created. Record a screenshot or video for operator review.
- [ ] Perf. Measure p95 confirmation with 100 selected rows. Compare against ticket 05 on the parent with no seed. Fail above 250 ms added or if ordinary no-seed confirmation p95 increases by more than 20%.
