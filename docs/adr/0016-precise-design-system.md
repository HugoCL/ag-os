# 0016. Precise is the Shell's default look

Status. Accepted on 2026-11-29. The [design system feature](../../.scratch/design-system/spec.md) implements it.

## Context

The Shell shipped with a neutral theme: an indigo accent on tinted surfaces, `system-ui`, one radius, and bordered cards. It works, and it looks like any default component kit. ag-os is sold to enterprises and used by one person at a time, and its interface should be recognisable without being loud. The [prototype](../../spikes/design-system/README.md) explored three directions and three variants of the chosen one.

## Decision

- The default Theme preset is **Precise**: ink on paper with one hue. The primary action is ink. A single blue, `signal`, marks the agent, selection, focus, links and the first data series.
- The preset contract gains two optional colour roles, `signal` and `signalForeground`. A preset without them uses `primary` and `primaryForeground`. Existing presets stay valid.
- Type is Instrument Sans for text and Geist Mono for system labels. Both ship as files inside the Shell under the SIL Open Font License. The Shell never fetches a font.
- Components live in `packages/shell/src/ui/` as React components with one plain CSS file that reads tokens only. No Tailwind, no Radix, no component library.
- The AI Elements keep their upstream names and anatomy and take AI SDK shapes as props. They are written here, as `Message` already is, with a notice in `packages/shell/NOTICE`.
- Icons are a copied subset of Lucide, as SVG markup with its ISC notice. There is no icon package.
- A dropdown is the system's own `Select`, not the browser's menu.

## Rejected

- **Install shadcn/ui and the AI Elements registry.** It brings Tailwind, Radix and a build step for generated classes. [ADR 0007](0007-small-toolchain.md) asks for a reason per dependency, and the components the Shell needs are few and simple.
- **Keep `system-ui`.** It costs nothing, and it is the largest reason the Shell looked generic. Two bundled files are about 60 KB.
- **A serif display face.** Tried and dropped: it read as a current fashion, not as ag-os.
- **A lime or orange signal.** Both were prototyped. A fill-only colour cannot be link text or a focus ring, and neither sat well in an enterprise install.
- **The brand hue as the primary button.** Tried as the cobalt direction. It spends the one hue on chrome and leaves nothing to mark the agent.

## Consequences

- No new package in `pnpm-workspace.yaml`. Two font files and their licences are added to the Shell.
- The preset version goes from 1 to 2. Version 1 files still load.
- The Shell's layout changes from a header over a bordered rail to a rail on the page and one inset panel.
- The ag-os logo is indigo and no longer matches. A recoloured mark is suggested in the prototype; choosing it is a person's decision.
- `Response` renders model Markdown. That is new behaviour with a security edge, and it needs tests that fail if model text becomes markup.
- Five UiSurface block kinds are drawn but stay out of the catalog until [ADR 0015](0015-generative-ui-catalog.md) is extended with their schema and bounds.
