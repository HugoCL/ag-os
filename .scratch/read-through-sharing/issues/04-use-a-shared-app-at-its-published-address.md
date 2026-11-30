# 04: Use a shared app at its published address

**What to build:** A teammate who holds an app share opens the published App at its own HTTPS origin, signing in with the deployment's default provider. Revoking the share, or a change to the App's sources, ends the open session.

**Blocked by:** [03](./03-use-a-teammates-app-from-the-shell.md)

**Status:** blocked

- [ ] Confirm prerequisites are on `main`.
- [ ] Limit edits to the App Gateway in `packages/kernel/src/app-gateway.ts`, `app-access.ts`, and the App session records. Do not change the Shell.
- [ ] The App Gateway replaces its owner-only check with `AppAccess.decide` and admits a recipient on every request. A recipient signs in with the deployment's default provider only. Identity links and alternate providers stay owner-only.
- [ ] An App session of a recipient is bound to the share and to a requirement version of the App's ledger. It ends when the share is revoked or the ledger grows.
- [ ] A failing recipient sees "No tienes acceso a las fuentes de este contenido". The message names no source. The audit log records the denial with the requirement keys.
- [ ] Unit. Cover the behavior above and run `pnpm check`. Cover the owner path, which is unchanged, and a recipient of another org. Add a control in which an entitled recipient succeeds.
- [ ] Live. Publish an App at its test origin. Open it as an entitled teammate. See a non-entitled teammate refused. Revoke and see an open session end on its next request. Record a screenshot or video for operator review.
- [ ] Perf. Measure p95 of a gateway request on the parent and on this change with the same fixture. Fail above 5 ms added.
