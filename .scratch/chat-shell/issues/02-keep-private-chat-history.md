# 02: Keep private chat history

**What to build:** A person starts a chat, refreshes, opens the same thread from the rail, and continues it with the earlier messages in context.

**Blocked by:** [01](./01-stream-the-first-chat-reply.md)

**Status:** ready-for-agent

**Tracker:** https://github.com/HugoCL/ag-os/issues/14

- [ ] Confirm prerequisites are on `main`.
- [ ] Limit edits to Shell chat routes, the kernel chat store and migrations, and the Agent message adapter.
- [ ] The kernel stores messages by chat, owner, and workspace. It reconstructs context from saved history, not a browser-supplied transcript.
- [ ] A duplicate request ID does not start another model call. Two tabs cannot commit competing replies. Cancelled and interrupted turns are visible and never replay on restart.
- [ ] An ID from another user or org fails for reads, mutations, and sends. A private response is never returned from a shared cache.
- [ ] Unit. Cover the behavior above and run `pnpm check`.
- [ ] Live. Use two OIDC users. Refresh and restart during the owner's flow. Reopen and continue from the saved thread. With the other user, open the same URL and show the denial. Record a screenshot or video for operator review.
- [ ] Perf. Load summaries with 500 private chats using the fixture. Compare p95 with the parent's workspace-list route as the new-route control. Fail above 100 ms server-side or if first-delta p95 from 01 increases by more than 20%.
