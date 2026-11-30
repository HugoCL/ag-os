# 05: See who else has an App open

**What to build:** A person with an App open, in the Shell or at its published address, sees the names of the other people who have it open, and whether each one can change it or only read it. This ticket is optional and lands last. The maintainer can drop it without touching the other tickets.

**Blocked by:** [04](./04-refresh-an-open-app-in-the-shell.md), [06](./06-refresh-a-published-app.md), and [read-through sharing 04](../../read-through-sharing/issues/04-let-a-teammate-read-a-live-app-from-the-shell.md), which lets a second person open an App. Until it is on `main`, only the owner can hold a live view, so presence has nothing to show.

**Status:** open

**Tracker:** https://github.com/HugoCL/ag-os/issues/64

- [ ] Confirm prerequisites are on `main`.
- [ ] Limit edits to `packages/kernel/src/live-hub.ts`, `shell-http.ts`, `app-gateway.ts` with its trusted renderer, `oidc.ts`, `identity-store.ts`, `migrations.ts`, `test-issuer.ts`, `packages/protocol/src/identity-api.ts`, and `packages/shell/src/apps.tsx`.
- [ ] Presence is the list of people who hold a live view of the App, by display name and level, with each person once. It counts live views on both surfaces. The hub pushes it as a `presence` event to each live view of the App when the list changes, on the Shell stream and on the App Gateway stream.
- [ ] Add `user.display_name` with a migration. Only the deployment's default provider fills it. `oidc.ts` asks for the scope `openid email profile` and fills it from the `name` claim on each sign-in, through `identity-store.ts`. That covers a default-provider sign-in on the App Gateway. An alternate provider never writes it, and `app-gateway.ts` keeps asking for `openid`. The test issuer in `test-issuer.ts` gains a `name` claim and a way to leave it out. When the claim is missing, the name is "Persona sin nombre". The name never falls back to an email address. In local owner mode the name is "Propietario".
- [ ] The hub checks the session and runs the access decision before each presence push, as it does for `stale`. A person who fails it gets no presence and loses the live view.
- [ ] The kernel does not store presence and does not audit it. The audit log already has the start and end of each live view.
- [ ] The Shell and the trusted renderer of the App Gateway show the other people above the App, as "También aquí: Ana (puede editar), Luis (solo lectura)". They do not list the person themselves.
- [ ] Unit. Cover a display name from the `name` claim on a Shell sign-in and on a default-provider sign-in on the App Gateway, an alternate provider that writes no name, a missing claim that never shows the email, a join, a leave, two tabs of one person, one person in the Shell and one on the App Gateway, a revoke that removes a person from the list, and a denied person who receives no presence. The control is an allowed person who receives the same list. Run `pnpm check`.
- [ ] Live. With two users and `$control-ui`, open one App as the owner and as a `reader`. See each name in the other's view. Revoke the share and see the name leave. Record a screenshot for operator review.
