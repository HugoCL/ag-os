# 04: Answer from approved MCP sources

**What to build:** A person selects two approved sources for a turn. The reply cites server-issued results from both, and the person can open each source label.

**Blocked by:** [02](./02-keep-private-chat-history.md)

**Status:** done

**Tracker:** https://github.com/HugoCL/ag-os/issues/16

- [x] Confirm prerequisites are on `main`.
- [x] Limit edits to Agent tools, connector client, kernel connector authorization and provenance, and Shell source picker and citation parts.
- [x] The configured workspace policy contains the endpoints, credentials, and exact read methods. A user without the relevant workspace or source grant cannot list or call the source. Scope, revocation, deadlines, result size, and per-turn bounds are checked server-side.
- [x] The browser and model cannot propose endpoints or remote write methods. Two MCP results may be combined, but text in a result never receives tool privileges. Failures name the source safely and do not expose raw credentials or server errors.
- [x] The kernel marks the chat as externally sourced before returning any connector content to inference. The mark survives retry, cancellation, response loss, and restart. Source rendering uses only authorized references and safe text.
- [x] Unit. Cover the behavior above and run `pnpm check`.
- [x] Live. Run two distinct Streamable HTTP MCP fixtures. Ask a question whose answer needs both. Disable one source and rerun. Show both working citations in the control and no call to the disabled source in the denial. Record a screenshot or video for operator review.
- [x] Perf. Measure p95 added by policy, provenance, and validation with fixed payloads and delays. Use the same local MCP calls without app plumbing as the control. Fail above 100 ms added, or on regression against the 01 stream budget with tools off.

## Configure sources

Set `AGOS_MCP_POLICY_FILE` to a server-side JSON array. Each source has `id`, `label`, an exact HTTPS `endpoint`, a read-only MCP tool name in `method`, and `credentialEnv` naming an `AGOS_MCP_CREDENTIAL_*` variable that holds a bearer token. Each entry in `grants` names an `orgId`, `workspaceId`, and `userId`. The read method accepts a `query` string and returns MCP text content.

Replace the policy file to remove a grant or set a source's `disabled` field to `true`. No restart is needed. Set `AGOS_MCP_ALLOW_EXTERNAL_MODEL=1` only if the configured non-loopback model may receive source data.
