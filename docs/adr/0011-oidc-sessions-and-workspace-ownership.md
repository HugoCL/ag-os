# 0011. Bind credentials and workspace access to the user

Status. Proposed in ticket 08.

## Decision

- Use one configured issuer and org per deployment. Identify a user by org, issuer and subject. Refresh the role from the verified email and `AGOS_FIRST_ADMINS` at sign-in.
- Put the kernel behind a TLS reverse proxy. Keep the login state, nonce, and PKCE verifier in a short-lived encrypted browser cookie, with a key generated at kernel startup. The provider enforces single use of its authorization code. The callback does not authenticate with a pre-existing session cookie. Cookie-authenticated WebSocket upgrades and logout require an exact allowed `Origin`.
- Hash random sessions and named API tokens with SHA-256. A session can mint a token; an API token cannot mint more tokens. Resolve credentials on each call rather than only at upgrade.
- Enforce org and owner scope in the store and the running-process lookup. Keep deduplicated bundle content separate from per-user rights to name a bundle ID. Keep workspaces and bundles written in local owner mode in that mode's scope. Admins can read the org audit, not take ownership of other workspaces.
- Audit a rejection once per sign-in attempt and actor. Name an existing user only if the provider identity passed validation. Otherwise record `anonymous` and the attempt ID. An anonymous refusal cannot suppress a later refusal for a known user.

## Consequences

A person who knows an ID cannot use it unless it is theirs in the org. Sharing needs an explicit authorization model later. Removing an address from `AGOS_FIRST_ADMINS` takes effect when the kernel restarts; a newly added admin must sign in. The reverse proxy must preserve `Origin`, WebSocket upgrades, and the public path; it should omit callback query strings from access logs.
