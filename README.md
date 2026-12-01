# ag-os

ag-os is one place to work with agents, generative apps, and artifacts. It is meant to deploy in closed environments, personal or enterprise, where nothing has to leave the network. Its security model and its app model come from [Cloudflare OS](https://github.com/cloudflare/cloudflare-os), and it does not depend on workerd alone.

Every app and every agent starts with no network, no host disk, and no credentials. A kernel grants each one the capabilities it needs and records every decision.

## Status

The kernel runs the same JavaScript bundle in a container or a workerd isolate. Apps use granted `kv` and `sqlite` resources. The kernel supports organization sign-in, approval before some writes, revocation, and a verifiable audit log.

The repository also includes the React web Shell (`packages/shell`), the Agent adapter for one operator-configured OpenAI-compatible endpoint (`packages/agent`), read-only MCP sources, checklist app drafts, private chat snapshot sharing, and the App Gateway for published apps. It runs on one Linux host and has no Blueprint sharing, multi-provider model gateway, or cluster packaging yet.

- `docs/architecture.md` has the design of the kernel, its two runtime drivers, and the packages in `packages/`.
- `docs/adr/` records the design decisions, including Shell transport and agent authority (ADR 0013), the App Gateway (ADR 0014), and the generative UI catalog (ADR 0015).
- `spikes/runtime/` has a throwaway prototype that ran the same app in both runtimes and tested that it could not escape. Its README has the results and the limits.
- `.scratch/kernel-spine/` holds the completed spec and tickets for the first milestone.
- `.scratch/chat-shell/` holds the spec and tickets for the Shell, Agent, MCP sources, app drafts, sharing, and the App Gateway.

## Prove the milestone

From the repository root on Linux, with access to a local Docker Engine and its Buildx plugin, run:

```sh
scripts/kernel-spine/11-scenario.sh
```

The command fetches missing base images and installs locked dependencies while building the test image. It then starts the kernel and a test identity provider, runs the [milestone checks](.scratch/kernel-spine/spec.md#done-means), and removes the test state. Each check prints a result. A failure exits nonzero.

During the checks, the kernel and identity provider share a container on a Docker `--internal` bridge. They talk over loopback. The production drivers launch apps and workerd boundaries with `--network none`. Unsandboxed conformance controls stay on the internal bridge and use a local fixture for HTTP and TCP. The other conformance jobs still run the public HTTP, TCP, and DNS probes. To verify the bridge blocks outbound requests, the scenario requests an HTTP fixture on a separate internal bridge. It must respond on its own bridge and be unreachable from the kernel's bridge.

Run the scenario only on a trusted checkout. The test runner needs the local Docker socket to launch guest containers. Guests do not receive the socket. The test issuer does not authenticate real users, and the command does not publish any ports.

## Work on it

Agents and people start with [`AGENTS.md`](AGENTS.md).

```sh
pnpm install        # Node 26 or later, pnpm 11 or later
pnpm check
```

Before you run `pnpm check` or `pnpm test` on macOS or a nearly full disk, note these current platform facts:

- App SQLite workers (`packages/kernel/src/sqlite.ts`, ADR 0010) set a 256 MiB data limit with `ulimit -d`, which macOS rejects. App `sqlite` state needs a Linux host today.
- The isolate driver (`packages/driver-isolate/src/driver.ts`, ADR 0005) copies the host's `workerd` binary into a Linux container image, so it needs a Linux host of the same architecture.
- `Store` refuses bundle uploads and writes that add app data when the data volume has less than 10% free space. Disk-backed tests in `pnpm test` fail on a volume with less than 10% free.
- On macOS, `pnpm lint`, `pnpm typecheck`, `pnpm --filter @ag-os/shell build`, and `pnpm skills:check` run without those Linux runtime paths.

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
| `AGOS_FIRST_ADMINS` | Comma-separated verified emails that receive admin access at sign-in unless an administrator has explicitly set their role with `agos admin role`. |
| `AGOS_SESSION_TTL_SECONDS` | Optional session lifetime, from 1 to 86,400 seconds. Default: 43,200. |
| `AGOS_STATE_DIR` | Private state directory. Default: `~/.agos`. Use a different directory for local owner development. |
| `AGOS_PORT` | Loopback listen port. Default: `8740`. Set `0` for an ephemeral port. |
| `AGOS_CONTAINER_RUNTIME` | Docker OCI runtime for container apps and the workerd boundary. Default: `runc`. |
| `AGOS_DEV_OIDC_HTTP` | Set `1` to allow HTTP on `127.0.0.1` for test OIDC only. Do not set it in a deployment. |
| `AGOS_APP_ROUTES` | Optional. Comma-separated `https://<app origin>=<appId>` pairs, one exact origin per published App, never the control origin. Unset means no App Gateway listener. |
| `AGOS_APP_PROVIDERS` | Optional JSON array of approved OIDC clients for published Apps in the installation's org. Each entry has `app` (App ID), `id`, `label`, `issuer`, `clientId`, `secretRef` (an environment variable name), and optional `tokenAuthMethod` (`client_secret_basic` or `client_secret_post`). |
| `AGOS_APP_GATEWAY_PORT` | Loopback port of the App Gateway listener. Default: `7071`. |
| `AGOS_APP_SESSION_TTL_SECONDS` | Optional App session lifetime, from 1 to 43,200 seconds. Default: 3,600. |

Visit `/auth/login` on the public kernel origin to sign in. Open `/rpc` over WebSocket from an allowed, same-site browser origin; the browser supplies the session cookie. Sign out with `POST /auth/logout` from that origin, including credentials. The API returns the caller through `whoAmI()`, and `admin()` returns the admin object or `null`.

Publish an App at its own HTTPS origin with `AGOS_APP_ROUTES`, then route that host at the TLS proxy to the App Gateway port. The proxy is the only public ingress; the kernel, the gateway, and the runtime listen privately. By default, opening the App sends the browser through `/auth/login` on the control origin and back with a single-use handoff that creates an App session for that origin only. Only the owner of the App's workspace gets in, checked again on every request. With Caddy:

```caddyfile
agos.example.com {
	reverse_proxy 127.0.0.1:8740
}
notes.apps.example.com {
	reverse_proxy 127.0.0.1:7071
}
```

Rate-limit `/auth/login`, `/auth/shell/login`, and `/auth/callback` at the reverse proxy by client IP. The two login routes start the same OIDC flow; Shell sign-in returns to `/shell`. Unfinished sign-ins use a short-lived encrypted cookie, not a shared server-side pool.

For each alternate OIDC client, register the App's exact `https://<app origin>/.agos/oidc/callback` at the provider. Discovery, authorization, token and signing-key endpoints must use the HTTPS origin of the configured issuer. Set the client secret in the environment variable named by `secretRef`, not in the JSON. Rate-limit new sign-ins and OIDC callbacks on app origins as well.

In the Shell, the owner opens **Acceso a la app**, links their account with the approved provider and activates it. When an alternate provider is unavailable, new App sign-ins are denied; Shell sign-in and the owner's **Volver al inicio de sesión principal** action still work. Removing the provider or its secret reference at the next kernel start revokes its App sessions and links but does not restore default sign-in.

To configure the Shell build, chat at `/shell`, and approved MCP sources, set these variables:

| Variable | Value |
|---|---|
| `AGOS_MODEL_ENDPOINT` | Base URL of the approved OpenAI-compatible endpoint. Use HTTPS, or HTTP on loopback for a local model. |
| `AGOS_MODEL_NAME` | Model name at that endpoint. |
| `AGOS_MODEL_API_KEY` | Optional API key for the endpoint. |
| `AGOS_MODEL_TOOLS` | Optional comma-separated tool list accepting `display-ui` for generative UI and `app-draft` for checklist app drafts and source-row drafts. Leave unset for text-only chat. A turn with selected MCP sources still sends the model the source-reading tool. |
| `AGOS_MCP_POLICY_FILE` | Optional path to a JSON array of approved read-only MCP sources. Each entry defines `id`, `label`, an exact HTTPS `endpoint`, a read-only tool `method`, `credentialEnv`, `grants` with `orgId`, `workspaceId`, and `userId`, and an optional `disabled` boolean. The kernel re-reads the file without a restart. |
| `AGOS_AGENT_PROFILES_DIR` | Optional directory of operator Agent profiles, one JSON object per `*.json` file, with the fields of ADR 0019. They join the built-in profiles in `packages/agent/profiles/`. The kernel reads the directory at startup and refuses to start if any file is malformed, over 128 KiB, or reuses a profile id. An org admin turns a profile off or on with `pnpm agos admin agent <perfil-id> <on\|off>`. |
| `AGOS_MCP_CREDENTIAL_*` | Environment variable holding the bearer token for an approved MCP source, named by that source's `credentialEnv` field. The variable name must start with `AGOS_MCP_CREDENTIAL_`. |
| `AGOS_MCP_ALLOW_EXTERNAL_MODEL` | Optional. Set to `1` to allow sending MCP source data or source-backed chat history to a non-loopback `AGOS_MODEL_ENDPOINT`. Without it, MCP sources require a loopback model endpoint. |
| `AGOS_SHELL_THEME` | Optional build-time theme preset ID for `pnpm --filter @ag-os/shell build`. Shipped presets in `packages/shell/presets/` are `ag-os` and `andes`. Default and unknown fallback: `ag-os`. |

From a signed-in browser RPC client, call `createApiToken("terminal", 3600)` to get a token valid for one hour. Copy the `token` field when it is returned; `listApiTokens()` shows metadata only. Set `AGOS_URL` to the kernel's public HTTPS origin and provide the token in `AGOS_API_TOKEN` through your shell or secret manager. Verify with `pnpm agos identity show`. Use `pnpm agos token list` and `pnpm agos token revoke <token-id>` to manage your tokens.

Run `scripts/kernel-spine/08-scenario.sh` to try the flow with a local test issuer and Docker. The scenario uses `AGOS_DEV_OIDC_HTTP=1` to permit HTTP on `127.0.0.1` only; do not set it for a deployment.

## Admin policy and audit

Use `pnpm agos --help` for the admin, observations, and audit commands. Limits apply across the organization; anything already running keeps its start-time process limits. These environment variables can lower the built-in upper bounds:

| Limit name | Environment variable | Built-in upper bound |
|---|---|---:|
| `memoryBytes` | `AGOS_MAX_PROCESS_MEMORY_BYTES` | 256 MiB |
| `cpus` | `AGOS_MAX_PROCESS_CPUS` | 1 |
| `pids` | `AGOS_MAX_PROCESS_PIDS` | 64 |
| `frameBytes` | `AGOS_MAX_PROCESS_FRAME_BYTES` | 1 MiB |
| `maxConcurrentCalls` | `AGOS_MAX_PROCESS_CONCURRENT_CALLS` | 16 |
| `maxCallsPerSecond` | `AGOS_MAX_PROCESS_CALLS_PER_SECOND` | 200 |
| `invokeMs` | `AGOS_MAX_PROCESS_INVOKE_MS` | 30,000 ms |
| `stderrBytes` | `AGOS_MAX_PROCESS_STDERR_BYTES` | 1 MiB |
| `workspaceProcesses` | `AGOS_MAX_WORKSPACE_PROCESSES` | 20 |
| `workspaceBundleBytes` | `AGOS_MAX_WORKSPACE_BUNDLE_BYTES` | 200 MiB |
| `appInvokeQueue` | `AGOS_MAX_APP_INVOKE_QUEUE` | 32 invocations waiting for one App |
| `appInvokeQueuePerActor` | `AGOS_MAX_APP_INVOKE_QUEUE_PER_ACTOR` | 4 of them from one person or flow |

Process memory has a 6 MiB minimum imposed by Docker.

The audit log keeps 90 days by default. `AGOS_MIN_AUDIT_RETENTION_DAYS` sets the shortest allowed retention (30 days by default). The kernel prunes at startup and once a day; `pnpm agos audit prune` applies the current policy now.

Observations expire with their audit events. `pnpm agos observations list` prints the oldest 100 retained observations. Use `--after <sequence>` with the last sequence on the page to continue and `--limit <count>` to request up to 1,000 observations.

Run `pnpm agos audit checkpoint > checkpoint.json` and copy the file to a separate trusted machine. Run `pnpm agos audit verify --checkpoint checkpoint.json` against that saved copy. Verification fails if the checkpoint event was changed, cut, or removed by retention. Keep a checkpoint whose event is still within retention.

Run `bash scripts/kernel-spine/10-scenario.sh` to test the admin workflow and detect a stored edit with a disposable kernel and a test issuer. The scenario requires Docker.

## License

ag-os is licensed under the Apache License 2.0. See [`LICENSE`](LICENSE).

The skills under `.agents/skills/` come from other projects and keep their own licenses, which are in `licenses/`.
