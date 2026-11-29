# 09: Open an app behind the App Gateway

**What to build:** An operator gives one deployed, source-free App its own HTTPS address. The owner opens the app in a browser and signs in with the deployment's OIDC provider. A signed-in non-owner cannot open it.

**Blocked by:** Kernel spine and the merged App Gateway plan update. This slice uses a deployed App fixture and does not wait for the Shell.

**Status:** ready-for-agent

**Tracker:** https://github.com/HugoCL/ag-os/issues/22

- [ ] Confirm prerequisites are on `main`.
- [ ] Limit edits to the App Gateway entry point, kernel publication and access checks, and deployment config. Use the existing runtime with a trusted App fixture. Do not add a public guest listener.
- [ ] Register an exact HTTPS origin and a kernel App for each publication. The owner signs in at the control origin and returns through a single-use handoff that creates only an app session. Only the trusted renderer and its approved operations are available.
- [ ] Authorize protected reads and writes before reaching the app. Reject unknown hosts, expired or revoked sessions, former owners, and sessions for another app. Reject writes from a different origin.
- [ ] The deployment rejects direct public access to the runtime. The Shell and Cap'n Web keep their existing login and do not accept an app session. Keep protected responses out of shared caches and credentials out of app inputs and audit logs.
- [ ] Unit. Cover route, session, and ownership checks with an allowed control for each refusal. Run `pnpm check`.
- [ ] Live. Drive a real TLS proxy, browser, test issuer, and runtime. Sign in as the owner and change data in the app. Show a signed-in non-owner and a revoked owner session are denied before the app runs. Confirm the runtime has no public route and the existing control-origin login still works for RPC. Capture a screenshot or video.
- [ ] Perf. Measure warm p95 time to first byte for an authorized read through the gateway with the same TLS proxy, App, and runtime as a private fixture route. Fail above 25 ms added p95. Keep the kernel spine budgets.
