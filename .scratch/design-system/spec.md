# Precise design system

Open the Shell and it looks like ag-os, not like a default component kit: ink on paper, one blue that marks the agent, and a chat where reading text and operating controls have different sizes. An operator still rebrands it with a preset and a logo, without touching a component.

The decision is in [ADR 0016](../../docs/adr/0016-precise-design-system.md). The reference is the prototype in [`spikes/design-system/`](../../spikes/design-system/README.md). Read its `guide.md` before any ticket, and build its gallery to see the target.

## What to build, in landing order

| PR | Delivers | Waits for | Main files |
|---|---|---|---|
| [01](issues/01-ship-the-precise-preset.md) | The Shell opens in Precise colours and fonts. Andes still works. | ADR 0016 accepted | `packages/shell/presets`, `preset.ts`, `theme.css`, `vite.config.ts` |
| [02](issues/02-restyle-settings-with-primitives.md) | **Configuración** is built from the new primitives, with a preset picker and a segmented mode control | 01 | new `packages/shell/src/ui/`, settings in `main.tsx` |
| [03](issues/03-frame-the-shell-in-one-panel.md) | The rail sits on the page and the content in one inset panel, at every width | 02 | `main.tsx`, `ui/` |
| [04](issues/04-read-and-write-a-chat-in-precise.md) | A chat reads in Precise: empty state, messages, rendered Markdown, the floating composer | 03 | `main.tsx`, `message.tsx`, `ui/` |
| [05](issues/05-show-what-the-agent-did.md) | Reasoning, tool calls and sources appear as a quiet trace under the reply | 04 | `main.tsx`, `source-parts.tsx`, `ui/` |
| [06](issues/06-show-generated-views-and-drafts.md) | A generated view and an app draft use the new blocks and the draft panel | 04 | `ui-surface.tsx`, `ui-surface-part.tsx`, `apps.tsx` |
| [07](issues/07-restyle-apps-and-sharing.md) | The app list, an open app, app access and both share dialogs use the primitives | 03 | `apps.tsx`, `chat-sharing.tsx`, `source-parts.tsx` |
| [08](issues/08-retire-the-old-shell-styles.md) | No rule from the old theme is left | 04, 05, 06, 07 | `theme.css` |
| [09](issues/09-extend-the-generative-ui-catalog.md) | A model can return figures, a table, a chart, steps and a question | 06 and a new ADR | `packages/agent/src/ui-surface.ts`, `ui/` |

Start 01 from `main` once this plan lands. 02 and 03 follow in order. After 03, branch 04 and 07 independently. After 04, branch 05 and 06 independently. Start 08 only when 04 to 07 are merged. 09 needs a decision record first and does not block anything.

Each of 01 to 07 changes what a person sees. The operator reviews a screenshot of the changed screens in light and dark before it merges.

## Rules for every ticket

- Write product code in `packages/shell`. Read the prototype; do not import from it or copy its files wholesale. It is React 18 with a global `React` and no types. The Shell is React 19, TypeScript and Vite.
- Components go in `packages/shell/src/ui/`, one file per family, with one stylesheet that reads tokens only. No hex value, pixel radius or font name in a component. If a value is missing, add a token in 01's contract.
- Keep the prototype's component names, prop names and class prefix (`ag-`) unless a ticket says otherwise, so the guidelines in `catalog.mjs` stay true. If you change one, update the prototype's guideline in the same pull request.
- Interface text is Spanish and follows the content rules in `guide.md`. Take wording from the prototype's previews.
- No new dependency. Icons are copied Lucide markup. Fonts are the two files in the prototype. If a ticket seems to need a package, stop and say why in the pull request.
- Every colour pair a ticket introduces must hold the minimums in `guide.md` in both modes and in both installed presets. 01 makes the build check them.
- Keyboard first. Every control is reachable and shows the focus ring. State is never colour alone.
- Do not change auth, the agent, the kernel, chat storage or the stream. These tickets change how the Shell looks and is laid out.

## The token contract

01 turns the prototype's `tokens.json` into the Shell's CSS variables. The names are the contract between a preset and every component:

| Group | Variables |
|---|---|
| Preset roles | `--background`, `--foreground`, `--card`, `--muted-foreground`, `--secondary`, `--border`, `--primary`, `--primary-foreground`, `--ring`, and the new `--signal`, `--signal-foreground` |
| Aliases | `--card-foreground`, `--popover`, `--popover-foreground`, `--secondary-foreground`, `--accent`, `--accent-foreground`, `--sidebar`, `--sidebar-foreground`, `--sidebar-accent`, `--sidebar-border`, `--chart-1`, `--chart-2` |
| Derived colour | `--signal-soft`, `--muted`, `--input`, `--overlay`, `--code`, `--code-foreground`, `--code-muted`, `--destructive`, `--success`, `--warning` with their `-foreground` and `-soft`, `--chart-3` to `--chart-5` |
| Type | `--font-sans`, `--font-heading`, `--font-mono`, `--text-base` |
| Space | `--space-1` to `--space-6`, `--space-8` |
| Radius | `--radius-sm`, `--radius`, `--radius-lg`, `--radius-xl`, `--radius-full` |
| Shadow | `--shadow-float`, `--shadow-overlay` |

The Shell sets `data-theme` to the preset and `data-mode` to light, dark or system, and uses `light-dark()` per role. Keep that. The prototype's four theme ids are a display convenience of its gallery, not the product model.

A preset sets the preset roles, two font stacks, `scale` and `radius`. Everything else has a default it may override. The other radius steps scale with `radius`.

## Not in this feature

- A runtime theme editor, per-org theme administration, or arbitrary CSS in a preset.
- `Confirmation`, `ChainOfThought`, `Context` and `InlineCitation`. They are drawn in the prototype, and no flow in the Shell produces what they show yet. Build each with the flow that needs it.
- A new ag-os logo. The prototype suggests a recoloured mark. Choosing it is a person's decision, outside these tickets.
- Syntax colouring in code blocks.
- A searchable `Select`.

## Verification

- **Unit.** `pnpm check` on a Linux host. Each ticket names the behaviour its tests must cover.
- **Live.** Use `$control-ui` against a running Shell with the test issuer and the deterministic model endpoint. Capture the changed screens at 1280px and 390px wide, in light and dark, in the ag-os preset, and once in Andes.
- **Compare.** Put the capture next to the same component in the prototype's gallery. Differences need a reason in the pull request.
- **Perf.** 01 and 04 record p95 first contentful paint with a cold cache and compare with their parent build. Fail above a 20% regression.
