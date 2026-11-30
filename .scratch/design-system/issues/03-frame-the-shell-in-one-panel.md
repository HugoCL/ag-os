# 03: Frame the Shell in one panel

**What to build:** A signed-in person sees the rail on the page background and their chat or app in one rounded panel beside it. On a phone the rail opens from a toggle and the panel fills the width.

**Blocked by:** [02](./02-restyle-settings-with-primitives.md)

**Status:** ready-for-agent

- [ ] Confirm prerequisites are on `main`.
- [ ] Add `ShellFrame` and `Rail` to `ui/` following the prototype. The rail shows the workspace, **Nuevo chat**, **Chats**, **Apps** and **Configuración**. The panel's bar shows the name of the open chat or app and its actions.
- [ ] Replace the header and bordered rail in `main.tsx` with `ShellFrame`. Every destination and action reachable today is still reachable: new chat, a chat, an app, settings, sign out, share.
- [ ] The current row carries `aria-current`. Empty lists show their sentence. The rail is a `nav` with a Spanish label.
- [ ] At 720px and below the rail is hidden behind a labelled toggle, opens over the content, and closes on Escape and on navigation. Focus moves into it when it opens and returns to the toggle when it closes.
- [ ] The signed-out and loading screens use the same paper and type, without the rail.
- [ ] Nothing scrolls sideways at any width from 320px up.
- [ ] Unit. Cover the rail's current row, empty states and the narrow toggle. Run `pnpm check`.
- [ ] Live. Navigate between two chats and an app with the keyboard at 1280px and 390px. Record both widths in light and dark.
