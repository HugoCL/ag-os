# Precise design-system prototype

A working prototype of **Precise**, the proposed default look of the Shell: tokens in four themes, 48 components and one composed page, with a guideline for each. It is the reference for the tickets in [`.scratch/design-system/`](../../.scratch/design-system/spec.md) and for [ADR 0016](../../docs/adr/0016-precise-design-system.md).

It is a prototype. Read it, then write the product code against the spec. Do not import from this directory.

## What is here

| Path | What it is |
|---|---|
| `guide.md` | The rules: the four ideas, colour, type, space, layout, content, and what each group of components is for. Read this first. |
| `tokens.json` | Every token with its value per theme and a note on where it is used. `light` and `dark` are Precise. `andes-light` and `andes-dark` are the existing Andes preset, kept to show a preset without `signal`. |
| `catalog.mjs` | One entry per component: its guideline and a preview in JSX. The guideline says what the consumer passes, when to use it, and what not to do. |
| `src/components.css` | All component styles. They read tokens only. |
| `src/*.jsx` | The components, written against a global `React` so they build with one esbuild call. `ai.jsx` takes AI SDK shapes: `status` from `useChat`, a `UIMessage`'s `parts`, a `ToolUIPart`. |
| `src/index.d.ts` | The props of every component, as documentation. It is not type-checked. |
| `src/icons.js` | The 48 Lucide icons the components use, as inner SVG markup. |
| `fonts/` | Instrument Sans and Geist Mono, Latin subset, with their SIL Open Font License texts. |
| `logos/ag-os-precise.svg` | The current ag-os mark with only its tile colour changed to the Precise `signal`. A suggestion. |

## Commands

Node 22 or later and pnpm. This is its own pnpm project, like `spikes/runtime`.

| Command | What it does |
|---|---|
| `pnpm install` | Installs esbuild, react and react-dom. They are used only to build the gallery. |
| `pnpm build` | Checks contrast, then writes `dist/gallery.html`: every component on one self-contained page with a theme switch. Open the file in a browser. |
| `pnpm contrast` | Runs only the contrast check: 188 pairs across the four themes against the minimums in `guide.md`. It exits non-zero if one misses. |

## What it proved

- One hue is enough. With ink as the primary action and `signal` kept to the agent, selection, focus, links and data, a full chat screen reads clearly in light and dark.
- The existing preset contract extends without breaking. Andes has no `signal` and renders every component by falling back to `primary`.
- The AI SDK shapes are sufficient props. `MessageParts` renders a `UIMessage` part by part with no adapter, including `tool-displayUi` and `data-sources` as the Shell emits them today.
- No new runtime dependency is needed. The components use React and plain CSS. Icons are copied markup, fonts are two files, and `Select` draws its own list.
- All 188 contrast pairs pass, including `signal` as link text on four grounds.

## What it did not prove

- It runs on React 18 from a classic script. The Shell is on React 19 with Vite and TypeScript. Nothing here uses a version-specific API, but it was not run there.
- No screen reader was used. `Select` and `Tabs` were driven by keyboard in a headless browser; the roles follow the ARIA patterns but are untested with assistive technology.
- `Response` is a small Markdown renderer written for the prototype. It has no test suite. The product needs one that proves model text can never become markup.
- `Select` positions its list with CSS only. Inside a container with `overflow: hidden` the list is clipped.
- First paint with two bundled fonts was not measured against the current `system-ui` build.
- `stat`, `table`, `chart`, `steps` and `choice` blocks are drawn but are not in the UiSurface catalog. They have no schema and no bounds.
- `Confirmation`, `ChainOfThought`, `Context` and `InlineCitation` have no flow in the product that would use them yet.
