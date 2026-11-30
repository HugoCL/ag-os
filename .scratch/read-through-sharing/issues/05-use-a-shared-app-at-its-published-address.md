# 05: Use a shared app at its published address

**What to build:** A teammate who holds a `reader` app share opens the published App at its own HTTPS origin, signing in with the deployment's default provider, and sees its live state. Revoking the share, or a change to the App's sources, ends the open session. A sourced App can be published, and it opens only for a teammate who can read its sources.

**Blocked by:** [04](./04-let-a-teammate-read-a-live-app-from-the-shell.md)

**Status:** open

**Tracker:** https://github.com/HugoCL/ag-os/issues/48

- [ ] Confirm prerequisites are on `main`.
- [ ] Limit edits to the App Gateway in `packages/kernel/src/app-gateway.ts`, `app-access.ts`, and the App session records. Do not change the Shell.
- [ ] The App Gateway replaces its owner-only check with `AppAccess.decide` and admits a recipient on every request. A recipient signs in with the deployment's default provider only. Identity links and alternate providers stay owner-only.
- [ ] An App whose access policy names an alternate OIDC provider is ineligible for recipient access in this plan. A recipient sees the generic denial "No tienes acceso a esta app." A recipient sign-in path for alternate providers is a follow-up.
- [ ] Lift the publication refusal for sourced Apps. `AppAccess.publish` refuses an App with a `source_seed`. Move that refusal onto the ledger and add a sourced live control, so a sourced App can be published and only owners and entitled recipients open it.
- [ ] Match the gateway checklist renderer to the sourced Shell path. The gateway caps a checklist at 20 items, and the sourced Shell path supports 100. Raise the gateway limit to 100 for a sourced App.
- [ ] The gateway delivers the `reader` level. Its invocations carry the level, and `dispatch` refuses every write as in [04](./04-let-a-teammate-read-a-live-app-from-the-shell.md). The `user` level arrives in [06](./06-let-a-teammate-operate-a-shared-app.md).
- [ ] An App session of a recipient is bound to the share, its level, and a requirement version of the App's effective requirements. It ends when the share is revoked, its level changes, or the requirements grow. The next request is allowed only if the recipient passes the new set.
- [ ] The gateway rechecks the share, its requirement version, and the current policy after the App answers and before the result is serialized. A request whose authorization lapsed while it ran returns the denial, not the data.
- [ ] A failing recipient sees "No tienes acceso a las fuentes de este contenido". The message names no source. The audit log records the denial with the opaque requirement reference, never a source id or label.
- [ ] Unit. Cover the behavior above and run `pnpm check`. Cover the owner path, which is unchanged, a recipient of another org, an alternate-provider App, a sourced publication, a checklist of more than 20 items, and a revoke and a ledger growth while a request is pending. A write attempt by a reader at the gateway is refused. Add a control in which an entitled recipient succeeds, and one in which the owner's same write succeeds.
- [ ] Live. Publish a source-free App and a sourced App at their test origins. Open each as an entitled teammate. See a non-entitled teammate refused. Revoke and see an open session end on its next request. Record a screenshot or video for operator review.
- [ ] Perf. Measure p95 of a gateway request on the parent and on this change with the same fixture. Fail above 5 ms added.
