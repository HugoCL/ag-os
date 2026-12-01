# 06: Refresh a published App

**What to build:** A person who uses a published App at its own address sees it reload when its state changes, as in the Shell. Access stays with the App Gateway.

**Blocked by:** [04](./04-refresh-an-open-app-in-the-shell.md)

**Status:** in-progress

**Tracker:** https://github.com/HugoCL/ag-os/issues/65

- [ ] Confirm prerequisites are on `main`.
  Stacked on ticket 04 (PR #81), which is not merged yet.
- [ ] Limit edits to `packages/kernel/src/app-gateway.ts`, with its trusted renderer at `/.agos/renderer.js` and its checklist page, `live-hub.ts`, and `server.ts`. `gateway-app.js` is a test App and may gain a write method for the tests. Add a published `sqlite` test App with an `init` method next to it. The release check in the spec uses it.
- [ ] The App Gateway serves one stream per tab as server-sent events on the App origin, with the App session. The browser opens a live view on it as in 04, with a POST route on the App origin. The stream id is random and bound to the App session, the App Gateway, and the App origin. The POST route accepts it only from that App session, and answers 404 otherwise. On reconnect the browser gets a new stream, as in 04. It never accepts a Shell session, and the Shell stream never accepts an App session. The stream refuses a request whose `Origin` is present and not the App origin, or whose `Sec-Fetch-Site` is present and not `same-origin`.
- [ ] The stream uses the same `LiveHub` and the same decision as the App Gateway's requests. Today that is the owner. Read-through sharing 05 and 06 add recipients, and the stream must follow without a change of its own.
- [ ] Each live view stores the hash of the App session and the App origin that opened it. The `GET /.agos/api/view` and `GET /.agos/api/list` routes name the live view id, and the hub accepts it only from that App session on that origin. Before each push the hub checks that the App session is still active.
- [ ] An App session that ends, through expiry, a provider switch, an unlinked identity, an unpublish, or a change of the share, its level, or its requirement version, ends the live view at once. The 60 second recheck of 04 covers the App Gateway too.
- [ ] The trusted renderer and the checklist page reload the view on `stale` and show "Ya no tienes acceso a esta app." when the stream ends for access.
- [ ] Keep the stream out of shared caches, as every private App Gateway response is.
- [ ] Unit. Cover a push through the App Gateway, an ended App session, a live view id from another App session ignored, a stream id from another App session answered with 404, a refused `Origin`, a Shell cookie refused on the App origin, and an App session refused on the Shell stream. Each refusal has a control in which the right session opens the stream. Run `pnpm check`.
- [ ] Live. Publish an App, open it at its address with `$control-ui`, change it through `agos app invoke`, and see it reload. Unpublish and see the view close. Record a video for operator review.
- [ ] Perf. Measure p95 of a protected App Gateway request on the parent and on this change. Fail above a 10% regression.
