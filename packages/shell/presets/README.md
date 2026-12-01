# Shell theme presets

Each preset is `<id>.json` and a local `<id>.svg` logo. The build reads every pair here, checks the version, tokens, and WCAG AA contrast, and skips a preset that fails with a warning. A logo with scripts, event handlers, or external references is skipped too.

A version 2 preset may also set `signal` and `signalForeground`, an optional `mono` font stack, and any derived colour from the token contract in [`.scratch/design-system/spec.md`](../../../.scratch/design-system/spec.md), such as `muted`, `input` or `code`. Each one it leaves out gets a default that the build computes from its other colours: `signal` falls back to `primary`, and `signalForeground` to `primaryForeground`. The check covers the derived colours too: text and `signal` at 4.5:1 on `background`, `card`, `secondary` and `muted`, each foreground on its fill, and `ring`, `input` and the charts at 3:1. Version 1 files still load and get the same defaults, but they cannot set an override. So a version 1 file is skipped only when it fails a pair that version 1 already checked. For any other pair it fails, the build warns and names the pair, and the file needs to move to version 2 to fix it.

The build turns each preset into CSS variables, the token contract in the spec. The Shell's stylesheets read only those variables. `src/ui/ui.css` holds every component, and the page's base rules in a `base` cascade layer that every other rule outranks. A screen with its own rules keeps them beside it, such as `src/apps.css`. Outside the two `@font-face` rules, none of them names a colour, a radius in pixels or a font family, and `src/stylesheets.test.ts` fails if one does. So a preset rebrands the Shell without a change to any component.

Only Instrument Sans and Geist Mono ship as files, in `../fonts/`. Another family in a stack works only if the device has it installed.

Set `AGOS_SHELL_THEME=<id>` when you run `pnpm --filter @ag-os/shell build` to change the installation default. Without it, or with an unknown id, the default is `ag-os`. People pick another installed preset and light, dark, or system mode in **Configuración**. Their choice is kept in the browser.
