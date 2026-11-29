# Shell theme presets

Each preset is `<id>.json` and a local `<id>.svg` logo. The build reads every pair here, checks the version, tokens, and WCAG AA contrast, and skips a preset that fails with a warning. A logo with scripts, event handlers, or external references is skipped too.

Set `AGOS_SHELL_THEME=<id>` when you run `pnpm --filter @ag-os/shell build` to change the installation default. Without it, or with an unknown id, the default is `ag-os`. People pick another installed preset and light, dark, or system mode in **Configuración**. Their choice is kept in the browser.
