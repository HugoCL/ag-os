# 01: Stream the first chat reply

**What to build:** A person signs in and streams one Spanish reply from the configured model. The Shell shows an empty state, the reply, and a way to stop or retry it.

**Blocked by:** None after the plan merges

**Status:** ready-for-agent

**Tracker:** https://github.com/HugoCL/ag-os/issues/12

- [ ] Confirm prerequisites are on `main`.
- [ ] Limit edits to `packages/shell`, `packages/agent`, the kernel HTTP and OIDC entry points, and the corresponding build and test entry points.
- [ ] An approved OpenAI-compatible endpoint receives the user request server-side. A local endpoint works with no external network. Setting an endpoint is an operator action, not a browser or model tool.
- [ ] The same OIDC session works for Shell and existing RPC. Return browser login to a fixed Shell path without breaking existing OIDC clients. Anonymous, expired, and wrong-Origin chat requests fail before inference. Sign-out or loss of the connection stops work. No browser token is introduced.
- [ ] Keyboard use and narrow layout work. The default semantic tokens are in place for ticket 03. Draft turns stay in the current page until ticket 02.
- [ ] Unit. Cover the behavior above and run `pnpm check`.
- [ ] Live. Sign in at the test issuer. Send a prompt to a streaming fixture, see two separate chunks, stop a delayed reply, and sign out. Show the corresponding denied POST using the fresh session as the control. Record a screenshot or video for operator review.
- [ ] Perf. Measure server-added p95 to first SSE delta with matched fixture delays. Use direct fixture streaming as the control. Fail above 150 ms added or on any kernel spine budget regression.
