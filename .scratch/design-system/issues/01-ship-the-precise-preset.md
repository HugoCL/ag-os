# 01: Ship the Precise preset

**What to build:** A person opens the Shell and sees Precise: paper and ink, the blue signal on links and focus, Instrument Sans for text and Geist Mono for labels. Switching to Andes in **Configuración** still works and looks as it does today in colour.

**Blocked by:** [ADR 0016](../../../docs/adr/0016-precise-design-system.md) accepted

**Status:** ready-for-agent

- [ ] Confirm prerequisites are on `main`.
- [ ] Limit edits to Shell presets, `preset.ts`, `theme.ts`, `theme.css`, the Vite theme plugin, bundled font files and `NOTICE`. Do not add components.
- [ ] Preset version 2 accepts optional `signal` and `signalForeground` per mode, and optional overrides for the derived colours in the spec's token contract. A version 1 file still loads. A missing `signal` falls back to `primary`, and a missing `signalForeground` to `primaryForeground`.
- [ ] The `ag-os` preset carries the Precise values from `spikes/design-system/tokens.json` (`light` and `dark`), `radius` 0.5625, and font stacks that start with Instrument Sans. Andes is unchanged apart from its version.
- [ ] The build emits every variable in the token contract for each preset, with `light-dark()` per colour role. Derived colours a preset does not set come from defaults computed at build time, never at runtime. Radius steps scale with the preset's `radius`.
- [ ] Instrument Sans and Geist Mono ship as local `woff2` files with `@font-face` rules and `font-display: swap`. The Shell makes no request to another origin for a font. Their licence texts are in the package and named in `NOTICE`.
- [ ] The preset check covers the pairs in `spikes/design-system/build.mjs`, including `signal` as text on four grounds. A preset that fails is skipped with a warning that names the pair, as today.
- [ ] Existing screens keep working with the old class names. Where an old rule used a variable that changed meaning (`--primary` is now ink), adjust that rule so nothing becomes unreadable. Do not restyle screens here.
- [ ] Unit. Cover version 1 and 2 parsing, the `signal` fallback, default derivation, radius scaling, and a rejected low-contrast `signal`. Run `pnpm check`.
- [ ] Live. Load the Shell in ag-os and Andes, light and dark. Record the chat and **Configuración** at desktop and narrow widths.
- [ ] Perf. Record p95 first contentful paint with a cold cache and compare with the parent build. Fail above a 20% regression.
