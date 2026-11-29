# 0014. Protect app web access at the App Gateway

Status. Accepted. Ticket 09 of the [Chat Shell milestone](../../.scratch/chat-shell/spec.md#protected-app-access) builds the default-provider path; the alternative provider is not built yet.

## Decision

- Configure one exact HTTPS origin per published App, separate from the Shell and other apps. The deployment's TLS proxy is the only public ingress. It routes approved hosts to the private App Gateway listener. The operator registers each route against an existing org, workspace, and App. Do not accept a destination URL from a browser, model, or Bundle.
- Keep OIDC verification at the trusted entry point and access policy in the kernel. For the default provider, use the existing control-origin sign-in and redeem a short-lived, single-use handoff bound to the app route and browser. Do not send the control session to the app origin. The alternative provider uses its own registered callback on the App Gateway. Bind its login attempt to the route, client, provider, and browser. Validate issuer, audience, signature, expiration, state, nonce, and PKCE.
- Use a host-only, secure, HTTP-only cookie and a short, revocable session bound to the route, resolved user, and policy version. Keep the return locations fixed by route configuration.
- On every protected request, the kernel resolves the current publication, user, org, workspace, and App. Deny unless the user still owns the eligible App. Check the exact origin on writes. Route only the trusted renderer and approved app operations. Keep private app responses out of shared caches. No direct public runtime listener, alternate Shell serving route for a protected App, or app credential accepted by Shell or RPC. The guest receives no browser credentials or authority to make grants.
- The installation operator registers app-specific OIDC client settings and a secret reference for an approved issuer. Scope the approved providers to the org and restrict discovery, token, and key fetches to approved HTTPS destinations. An app owner can activate an approved provider after signing in with both their current ag-os account and the new provider. Map its verified issuer and subject to that existing user for the App. Do not match by email, create an org member, or grant access based only on IdP sign-in.
- Recheck current policy and user on each request. When an owner switches or disables a provider, unlinks their identity, or unpublishes an App, invalidate affected sessions. Fail closed when the selected provider or policy is unavailable. Keep the recovery settings behind Shell auth. Audit access decisions and policy changes without logging tokens, secrets, or callback queries.

## Consequences

The App Gateway protects browser access to deployed apps. It does not replace kernel workspace checks or the guest capability boundary. Existing tools and Shell management retain their own authority. A Blueprint and an installed copy do not inherit publication or identity configuration.

An ingress-only login check would leave app access policy separate from current kernel ownership. A shared Shell cookie would give an app origin a credential for the control plane. A gateway-scoped session and per-request kernel decision avoid both. The first implementation does not include arbitrary HTTP upstreams, guest web servers, non-OIDC providers, public apps, or live access by a recipient.
