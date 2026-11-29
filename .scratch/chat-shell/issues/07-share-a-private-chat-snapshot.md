# 07: Share a private chat snapshot

**What to build:** The owner previews a source-free snapshot, selects a named teammate, and sends a link. The teammate can read that snapshot but not continue or browse the owner's chat.

**Blocked by:** [04](./04-answer-from-approved-mcp-sources.md)

**Status:** done

**Tracker:** https://github.com/HugoCL/ag-os/issues/18

- [x] Confirm prerequisites are on `main`.
- [x] Limit edits to Kernel snapshot and recipient-grant records, Shell sharing dialog and recipient route, and scoped share audit records.
- [x] Only immutable, source-free snapshots can be shared. The preview matches what the recipient sees. Live app parts, source payloads, tokens, and private internal metadata are absent.
- [x] The owner can revoke the grant. New requests by signed-out, uninvited, revoked, and cross-org users cannot read or enumerate it, including by changing IDs. No shared caching.
- [x] Sourced or derived conversations fail server-side even if a stale client offers a share button. Recheck the snapshot's provenance at issuance and do not link to underlying live data.
- [x] Unit. Cover the behavior above and run `pnpm check`.
- [x] Live. Use owner, recipient, and uninvited test users. Share, read, append a turn to the original chat and prove the snapshot stays unchanged, then revoke and show the denial. Try to share a sourced chat. Record a screenshot or video for operator review.
- [x] Perf. Measure p95 reads of a 100-message snapshot under the same database fixture as a private chat of that size on the parent. Fail above 50 ms added server-side.
