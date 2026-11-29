# 10: Choose an OIDC provider for an app

**What to build:** An installation operator configures their org's OIDC provider. In **Acceso a la app**, the owner links their account and makes that provider the sign-in for one protected App without changing Shell login or another App.

**Blocked by:** [05](./05-create-an-app-from-a-brief.md), [09](./09-open-an-app-behind-the-access-gateway.md)

**Status:** ready-for-agent

**Tracker:** https://github.com/HugoCL/ag-os/issues/23

- [ ] Confirm prerequisites are on `main`.
- [ ] Limit edits to App Gateway provider config, kernel identity links and access policy, and Shell app access settings. Only operator-approved org providers and server-side secret references are accepted. The owner can choose an approved provider but cannot submit a URL or secret from the Shell.
- [ ] Enable these settings for a published, source-free checklist App from ticket 05. Its Shell launch link uses the App Gateway. There is no alternate route that serves the published App without the gateway policy.
- [ ] Before activation, bind a verified issuer and subject to the owner's existing identity and this App after both sign-ins. A valid account with the same email, a different issuer, or no current app ownership is not a match. The alternate provider cannot create a member, grant app access, or sign in to the Shell.
- [ ] Switching, unlinking, or disabling the provider invalidates affected app sessions. If provider sign-in fails, deny access instead of falling back. The owner can restore the default from the Shell without the alternate provider. A Blueprint install inherits no access configuration.
- [ ] Unit. Cover the binding, org scope, policy changes, recovery, and unchanged Shell login with allowed controls. Run `pnpm check`.
- [ ] Live. Configure two local OIDC issuers. As one owner, link and activate the second issuer for one App and leave another on the default. Use a fresh browser session to sign in to both. Show denial for an unlinked account with the same email. Switch back from the Shell while the second issuer is unavailable and show that its existing sessions no longer work. Capture a screenshot or video.
- [ ] Perf. Compare warm p95 time to first byte for authorized reads on the same App with the default and alternate providers. Fail above 5 ms added p95. An authorized request must not call the provider after the session is established.
