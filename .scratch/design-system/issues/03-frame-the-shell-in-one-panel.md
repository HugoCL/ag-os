# 03: Frame the Shell in one panel

**What to build:** A signed-in person sees the rail on the page background and their chat or app in one rounded panel beside it. On a phone the rail opens from a toggle and the panel fills the width.

**Blocked by:** [02](./02-restyle-settings-with-primitives.md)

**Status:** done

- [x] Confirm prerequisites are on `main`. 01 and 02 merged as 02dd955 and 49ad535.
- [x] Add `ShellFrame` and `Rail` to `ui/` following the prototype. The rail shows the workspace, **Nuevo chat**, **Chats**, **Apps** and **Configuración**. The panel's bar shows the name of the open chat or app and its actions.
- [x] Replace the header and bordered rail in `main.tsx` with `ShellFrame`. Every destination and action reachable today is still reachable: new chat, a chat, an app, settings, sign out, share. Also kept: **Agentes**, the preset logo, the workspace picker, the app list, **Crear app**, both access lists, and **Configuración** when signed out. Sharing an app stays inside the open app until 07.
- [x] The current row carries `aria-current`. Empty lists show their sentence. The rail is a `nav` with a Spanish label.
- [x] At 720px and below the rail is hidden behind a labelled toggle, opens over the content, and closes on Escape and on navigation. Focus moves into it when it opens and returns to the toggle when it closes. It also closes from a click outside and from a **Cerrar navegación** button inside it, for a screen reader on a phone.
- [x] The signed-out and loading screens use the same paper and type, without the rail.
- [x] Nothing scrolls sideways at any width from 320px up. Checked at 320, 360, 390, 720, 721, 900, 901 and 1280, with the rail open and closed, with and without scrollbars that take room.
- [x] Unit. Cover the rail's current row, empty states and the narrow toggle. Run `pnpm check`. `pnpm check` needs Linux, so CI on the pull request is its evidence. `ui/rail.test.ts` covers the logic `Rail` and `ShellFrame` call; the DOM behaviour is checked in Chromium by the scratch harness and the live capture, because the Shell has no DOM test setup.
- [ ] Live. Navigate between two chats and an app with the keyboard at 1280px and 390px. Record both widths in light and dark. Done with a stubbed app: creating an app needs Linux (the app SQLite worker's `ulimit -d`), so the run stubs the app list, the app's access check and its checklist with browser routes. The run also visits the app list and **Agentes** and starts an agent chat. The captures also show the empty app list and the rail's empty states.
