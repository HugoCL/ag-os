# 02: Restyle Configuración with the primitives

**What to build:** A person opens **Configuración** and picks a preset from cards that show its colours, and a mode from a segmented control. The dialog, its buttons and its controls are the new primitives.

**Blocked by:** [01](./01-ship-the-precise-preset.md)

**Status:** done

- [ ] Confirm prerequisites are on `main`. Not true yet: 01 is open as PR #42, and this ticket stacks on its branch `feat/precise-preset`.
- [x] Create `packages/shell/src/ui/` with its stylesheet and these components, typed, following the prototype's guidelines: `Icon`, `Button`, `Badge`, `Status`, `Input`, `Textarea`, `Field`, `Checkbox`, `Switch`, `Select`, `Card`, `Alert`, `Avatar`, `Tabs`, `Dialog`, `Progress`, `Skeleton`, `Kbd`, `ThemeSettings`.
- [x] `Icon` uses copied Lucide markup for the icons the Shell needs, with the ISC notice in `NOTICE`. No icon package.
- [x] `Select` draws its own list. Arrows, Home, End, Enter, Space, Escape and typing a letter work. Focus stays on the trigger. It closes on an outside click and opens upward when there is no room below.
- [x] `Dialog` stays on the native `<dialog>` so the browser traps focus and Escape closes it.
- [x] **Configuración** uses `Dialog` and `ThemeSettings`. The choice still applies at once, is stored in the browser, and is restored before paint.
- [x] Other screens are untouched and still render. The chat screen is pixel-identical to 01 in both presets, modes and widths. Screens that start an app cannot run on macOS.
- [x] Unit. Cover `Select` keyboard behaviour and disabled options, `Tabs` arrow keys, `Field` wiring of label, hint and error, and `Dialog` open and close. Run `pnpm check`. `pnpm check` needs Linux, so CI on the pull request is its evidence. Since review round 2, unit tests cover the `Select` keys and list placement and the `Dialog` props contract (a typecheck test). `Tabs`, `Field` and `Dialog` behaviour is checked in Chromium by the scratch harness, because the Shell has no DOM test setup.
- [ ] Live. Change preset and mode using only the keyboard, reload, and confirm the choice held. Record **Configuración** in light and dark at desktop and narrow widths, with the `Select` list open in one capture. Done except the last clause: **Configuración** has no `Select` (presets are cards and mode is a segmented control), so the open list was captured on a scratch page that renders the primitives with the Shell's theme. Placing a `Select` in **Configuración** is the operator's call.
