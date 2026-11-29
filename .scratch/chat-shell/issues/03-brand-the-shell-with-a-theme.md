# 03: Brand the Shell with a theme

**What to build:** An operator installs a branded preset without editing components. A person switches presets or light and dark mode in **Configuración**.

**Blocked by:** [01](./01-stream-the-first-chat-reply.md)

**Status:** ready-for-agent

**Tracker:** https://github.com/HugoCL/ag-os/issues/13

- [ ] Confirm prerequisites are on `main`.
- [ ] Limit edits to Shell theme CSS, assets, settings, and visual fixtures. Do not change auth, agent, or chat storage.
- [ ] The ag-os and example brand presets use the same semantic variables for the rail, composer, AI Elements, and future app renderer. A different installation default needs only config and a local asset.
- [ ] The browser stores the user's selection locally and restores it before paint. It falls back safely on invalid preset versions, unknown names, or bad token values. Presets cannot add executable or remote content.
- [ ] Both presets meet WCAG AA text contrast in light and dark modes. The transcript, composer, and settings work with keyboard and narrow widths.
- [ ] Unit. Cover the behavior above and run `pnpm check`.
- [ ] Live. Load the default Shell, apply the alternate logo and palette, reload, and switch back using only the keyboard. Record desktop and narrow layouts. Record a screenshot or video for operator review.
- [ ] Perf. Record p95 first contentful paint with a cold-cache local browser and fixed viewport. Compare to the parent Shell build. Fail above 20% regression in either preset.
