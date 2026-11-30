# 02: Restyle Configuración with the primitives

**What to build:** A person opens **Configuración** and picks a preset from cards that show its colours, and a mode from a segmented control. The dialog, its buttons and its controls are the new primitives.

**Blocked by:** [01](./01-ship-the-precise-preset.md)

**Status:** ready-for-agent

- [ ] Confirm prerequisites are on `main`.
- [ ] Create `packages/shell/src/ui/` with its stylesheet and these components, typed, following the prototype's guidelines: `Icon`, `Button`, `Badge`, `Status`, `Input`, `Textarea`, `Field`, `Checkbox`, `Switch`, `Select`, `Card`, `Alert`, `Avatar`, `Tabs`, `Dialog`, `Progress`, `Skeleton`, `Kbd`, `ThemeSettings`.
- [ ] `Icon` uses copied Lucide markup for the icons the Shell needs, with the ISC notice in `NOTICE`. No icon package.
- [ ] `Select` draws its own list. Arrows, Home, End, Enter, Space, Escape and typing a letter work. Focus stays on the trigger. It closes on an outside click and opens upward when there is no room below.
- [ ] `Dialog` stays on the native `<dialog>` so the browser traps focus and Escape closes it.
- [ ] **Configuración** uses `Dialog` and `ThemeSettings`. The choice still applies at once, is stored in the browser, and is restored before paint.
- [ ] Other screens are untouched and still render.
- [ ] Unit. Cover `Select` keyboard behaviour and disabled options, `Tabs` arrow keys, `Field` wiring of label, hint and error, and `Dialog` open and close. Run `pnpm check`.
- [ ] Live. Change preset and mode using only the keyboard, reload, and confirm the choice held. Record **Configuración** in light and dark at desktop and narrow widths, with the `Select` list open in one capture.
