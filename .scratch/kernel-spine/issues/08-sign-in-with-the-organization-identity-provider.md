# 08: Sign in with the identity provider of the organization

**What to build:** A person signs in to ag-os with the identity provider of their organization and sees only what belongs to them. An admin named in the environment becomes the first admin. The command line works with a token that expires. The local owner mode of ticket 03 stays a development flag.

**Blocked by:** 04

**Status:** ready-for-agent

- [ ] Sign-in is OpenID Connect with the authorization code flow and PKCE. The issuer, the client, and the list of first admins come from environment variables, and no API can change them.
- [ ] A session is a random token in an `HttpOnly` cookie. The kernel stores only its hash. Sign-out and expiry end it.
- [ ] The API accepts a cookie session only from an origin on its allow list, on the WebSocket upgrade and on every HTTP route that changes state. A test connects with a valid cookie and another origin and is refused. Its control uses the allowed origin and works.
- [ ] The command line uses an API token with a name and an expiry. The kernel stores only its hash, and the owner can revoke it.
- [ ] Every API call names its user, and every query filters by org.
- [ ] A member cannot list, read, change, start, invoke, or stop anything in a workspace of another member. Each refusal has a test, and each test has a control where the owner succeeds.
- [ ] A member cannot use an id of another member inside their own workspace. Tests try a bundle, an app, a resource, a grant, and a process of another member, and one of another org, in every call that takes such an id. Each one is refused.
- [ ] An admin gets the admin API object. A member who asks for it gets nothing.
- [ ] Sign-in refuses each of these, with a test for each. A wrong issuer, a wrong audience, an expired token, a bad signature, a nonce that does not match, a state that does not match, and an email that the provider did not verify.
- [ ] Sign-in, sign-out, a refused sign-in, and the creation and revocation of a token each write an audit event that names the user.
- [ ] Unit. `pnpm check` is green.
- [ ] Live. A scenario script starts the kernel with a test identity provider, signs in as an admin and as a member, and shows the refusals above. Its output is in the pull request.
- [ ] Perf. None. Sign-in is not a hot path. Say so in the pull request.

## Decisions already made

- Sign-in settings stay in the environment so that a stolen admin session cannot change them. Cloudflare OS does the same. See `docs/cloudflare-os.md`.
- Use a maintained library for the OpenID Connect protocol and for token verification. Do not write the protocol by hand.
- Filtering each query by org is not enough. Every id that arrives in a call is checked against the caller before it is used.
