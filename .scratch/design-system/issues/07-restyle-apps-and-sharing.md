# 07: Restyle apps and sharing

**What to build:** A person sees their apps as cards that say who can see each one, opens an app in the panel, sets its access, and shares a chat or an app from dialogs that state what will and will not happen.

**Blocked by:** [03](./03-frame-the-shell-in-one-panel.md)

**Status:** done

- [ ] Confirm prerequisites are on `main`. (03 is on `main`. This branch stacks on 06, pull request #77, which waits for review; this line waits for #77 to merge.)
- [x] Add `AppCard` to `ui/` following the prototype. The app list uses it: the app's initial as its mark, visibility written out with an icon, and a warning badge on an app that holds data from sources.
- [x] The open app, **Acceso a la app**, the chat share dialog, the Blueprint share dialog, the recipient's snapshot view and the source picker use `Dialog`, `Field`, `Input`, `Select`, `Checkbox`, `Alert`, `Badge` and `Button`. Their behaviour and wording are unchanged.
- [x] Each share dialog has one ink button that names the outcome, and says what is included before the owner chooses a recipient. An ineligible item says why in an `Alert`.
- [x] Errors use `Alert` with the destructive tone and offer **Reintentar** where retrying can help. Loading uses a status line, with a `Skeleton` where the shape is known.
- [x] Unit. Cover `AppCard` visibility and sourced states. Existing sharing and app tests still pass. Run `pnpm check`. (`pnpm check` needs Linux for app SQLite and the isolate driver; CI on the pull request runs it.)
- [x] Live. Share a chat with a named teammate, revoke it, share an app as a Blueprint, and change an app's sign-in provider, using only the keyboard. Record each dialog in light and dark, and the app list at desktop and narrow widths. (Real kernel on macOS: its state on a RAM disk, because the data volume is under the Store's free-space floor, and the app's HTTPS origin served by a local TLS proxy.)
