# ag-os

ag-os is one place to work with agents, generative apps, and artifacts. It is meant to deploy in closed environments, personal or enterprise, where nothing has to leave the network. Its security model and its app model come from [Cloudflare OS](https://github.com/cloudflare/cloudflare-os), and it does not depend on workerd alone.

Every app and every agent starts with no network, no host disk, and no credentials. A kernel grants each one the capabilities it needs and records every decision.

## Status

The kernel runs container apps, stores their control data, and supports organization sign-in.

- `docs/architecture.md` has the design of the kernel and its two runtime drivers, isolates on workerd and containers.
- `spikes/runtime/` has a throwaway prototype that ran the same app in both runtimes and tested that it could not escape. Its README has the results and the limits.
- `.scratch/kernel-spine/` has the spec and the tickets for the first milestone.

## Work on it

Agents and people start with [`AGENTS.md`](AGENTS.md).

```sh
pnpm install        # Node 26 or later, pnpm 11 or later
pnpm skills:check
```

## Try the local store

Run `node scripts/audited-store.mjs` after installing dependencies. The script starts a local kernel, drives `agos`, and prints the audit events. It removes its state when it exits.

To use your own state, run `pnpm --filter @ag-os/kernel start --dev-local-owner` in one terminal and `pnpm agos --help` in another. Both commands use `AGOS_STATE_DIR` (default `~/.agos`) and `AGOS_PORT` (default `8740`). A relative `AGOS_STATE_DIR` starts at the repository root, regardless of where you run either command. With `pnpm agos bundle upload`, pass paths relative to the repository root, with the entry file first. To upload from a different directory, run `/path/to/ag-os/packages/cli/src/agos.ts bundle upload <entry> [other files...]` from that directory.

## Sign in with an organization

Run `pnpm --filter @ag-os/kernel start` behind a TLS reverse proxy that forwards HTTP and WebSocket upgrades to the kernel's loopback port. Set these environment variables before starting:

| Variable | Value |
|---|---|
| `AGOS_OIDC_ISSUER` | The HTTPS issuer URL advertised by the organization's OIDC provider. |
| `AGOS_OIDC_CLIENT_ID`, `AGOS_OIDC_CLIENT_SECRET` | A confidential web client with authorization code, S256 PKCE, and the `openid email` scopes. The provider must return verified email in the ID token. |
| `AGOS_OIDC_TOKEN_AUTH_METHOD` | Optional token endpoint method, `client_secret_basic` or `client_secret_post`. The kernel prefers Basic when the provider supports both. Set this if the client's registration requires Post. |
| `AGOS_OIDC_REDIRECT_URI` | Register the HTTPS URL ending in `/auth/callback` with the provider. |
| `AGOS_ALLOWED_ORIGINS` | Comma-separated exact HTTPS origins for the browser client, such as `https://agos.example.com`. |
| `AGOS_FIRST_ADMINS` | Comma-separated verified emails to grant admin access at sign-in. Other accounts are members. |
| `AGOS_SESSION_TTL_SECONDS` | Optional session lifetime, from 1 to 86,400 seconds. Default: 43,200. |
| `AGOS_STATE_DIR`, `AGOS_PORT` | Private state directory and loopback port. Use a different directory for local owner development. |

Visit `/auth/login` on the public kernel origin to sign in. Open `/rpc` over WebSocket from an allowed, same-site browser origin; the browser supplies the session cookie. Sign out with `POST /auth/logout` from that origin, including credentials. The API returns the caller through `whoAmI()`, and `admin()` returns the admin object or `null`.

Rate-limit `/auth/login` at the reverse proxy by client IP; the kernel keeps a bounded pool and refuses new attempts when it is full rather than dropping in-progress sign-ins.

From a signed-in browser RPC client, call `createApiToken("terminal", 3600)` to get a token valid for one hour. Copy the `token` field when it is returned; `listApiTokens()` shows metadata only. Set `AGOS_URL` to the kernel's public HTTPS origin and provide the token in `AGOS_API_TOKEN` through your shell or secret manager. Verify with `pnpm agos identity show`. Use `pnpm agos token list` and `pnpm agos token revoke <token-id>` to manage your tokens.

Run `scripts/kernel-spine/08-scenario.sh` to try the flow with a local test issuer and Docker. The scenario uses `AGOS_DEV_OIDC_HTTP=1` to permit HTTP on `127.0.0.1` only; do not set it for a deployment.

## License

ag-os is licensed under the Apache License 2.0. See [`LICENSE`](LICENSE).

The skills under `.agents/skills/` come from other projects and keep their own licenses, which are in `licenses/`.
