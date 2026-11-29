# 01: Scaffold the workspace and continuous integration

**What to build:** A contributor clones the repository, runs one install command and one check command, and gets the same result that CI gets on every pull request. The repository becomes a pnpm workspace with `packages/*`, TypeScript that Node runs directly, a linter, and a test runner. The first real module, the JSON value parser of `packages/protocol`, exercises the whole toolchain.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] `pnpm install` at the root succeeds under the settings in `pnpm-workspace.yaml`, and the workspace lists `packages/*`. `spikes/runtime` stays its own project.
- [ ] `pnpm check` runs the linter, `tsc --noEmit` in strict mode, `node --test` for every package, and `pnpm skills:check`. It exits 0.
- [ ] Node runs the TypeScript files directly. There is no build step, and the compiler settings allow only syntax that Node can strip.
- [ ] `packages/protocol` exports branded id types, `JsonValue`, and a parser that accepts plain JSON values and rejects everything else, such as `BigInt`, typed arrays, functions, and cycles.
- [ ] A GitHub Actions workflow runs `pnpm check` on Linux for every pull request and for every push to `main`.
- [ ] A second CI job runs `node harness/escape.mjs docker` and `node harness/escape.mjs workerd` in `spikes/runtime` and uploads the results. Rows about the decoy server can read UNPROVEN on Linux, because the decoy listens on an address that a control container cannot reach there. Record them and do not edit the spike. Ticket 04 fixes the decoy in the conformance suite.
- [ ] Unit. The parser has a test for each rejected kind of value.
- [ ] Live. The CI run of the pull request is green, and the pull request links to it. A commit with a failing test turned CI red once, and the pull request links to that run too.
- [ ] Perf. None. No runtime path exists yet. Say so in the pull request.

## Decisions already made

- The toolchain is Node 26, `node:test`, and `node:sqlite`. See `docs/adr/0007-small-toolchain.md`.
- New development dependencies are the linter and TypeScript only. Pin exact versions that are at least three days old.
