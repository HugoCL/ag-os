# ag-os

ag-os is one place to work with agents, generative apps, and artifacts. It is meant to deploy in closed environments, personal or enterprise, where nothing has to leave the network. Its security model and its app model come from [Cloudflare OS](https://github.com/cloudflare/cloudflare-os), and it does not depend on workerd alone.

Every app and every agent starts with no network, no host disk, and no credentials. A kernel grants each one the capabilities it needs and records every decision.

## Status

ag-os is at the design stage. Nothing here is usable yet.

- `docs/architecture.md` has the design of the kernel and its two runtime drivers, isolates on workerd and containers.
- `spikes/runtime/` has a throwaway prototype that ran the same app in both runtimes and tested that it could not escape. Its README has the results and the limits.
- `.scratch/kernel-spine/` has the spec and the tickets for the first milestone.

## Work on it

Agents and people start with [`AGENTS.md`](AGENTS.md).

```sh
pnpm install        # Node 26 or later, pnpm 11 or later
pnpm skills:check
```

## License

ag-os is licensed under the Apache License 2.0. See [`LICENSE`](LICENSE).

The skills under `.agents/skills/` come from other projects and keep their own licenses, which are in `licenses/`.
