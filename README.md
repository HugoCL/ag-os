# ag-os

ag-os is one place to work with agents, generative apps, and artifacts. It is meant to deploy in closed environments, personal or enterprise, where nothing has to leave the network. Its security model and its app model come from [Cloudflare OS](https://github.com/cloudflare/cloudflare-os), and it does not depend on workerd alone.

Every app and every agent starts with no network, no host disk, and no credentials. A kernel grants each one the capabilities it needs and records every decision.

## Status

The kernel stores workspaces, bundles, apps, and audit events. It does not run apps yet.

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

## License

ag-os is licensed under the Apache License 2.0. See [`LICENSE`](LICENSE).

The skills under `.agents/skills/` come from other projects and keep their own licenses, which are in `licenses/`.
