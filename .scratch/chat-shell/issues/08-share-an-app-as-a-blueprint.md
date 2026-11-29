# 08: Share an app as a Blueprint

**What to build:** An owner sends a named teammate a Blueprint for a source-free app. The teammate installs a separate copy into their own workspace.

**Blocked by:** [06](./06-build-a-mini-app-from-sources.md), [07](./07-share-a-private-chat-snapshot.md)

**Status:** ready-for-agent

**Tracker:** https://github.com/HugoCL/ag-os/issues/19

- [ ] Confirm prerequisites are on `main`.
- [ ] Limit edits to Kernel Blueprint publication and import, the recipient-grant mechanism from 07, and Shell app sharing and install views.
- [ ] Publish only the safe versioned app spec reached by the preview. Reject sourced drafts and apps. Include no original data, history, credentials, grants, or raw Bundle access.
- [ ] The recipient must have an active share grant and own the destination workspace. Install creates empty, independent state and only fixed required grants. A repeated install request ID cannot create duplicate copies.
- [ ] Revoke stops new reads and installs. It does not remove a previously installed copy. The UI explains this before sharing.
- [ ] Unit. Cover the behavior above and run `pnpm check`.
- [ ] Live. With two users, share a blank-brief app that has private items, install it, and show an empty independent copy. Revoke, show a new install is denied, and show a sourced app cannot be published. Record a screenshot or video for operator review.
- [ ] Perf. Measure p95 of install through the same first app read the parent uses in 05, with the same image and template. Fail above 200 ms added or on a regression of more than 20% in unchanged app confirmation.
