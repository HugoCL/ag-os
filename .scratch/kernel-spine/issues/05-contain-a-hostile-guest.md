# 05: Contain a hostile guest

**What to build:** A guest that misbehaves hurts only itself. The kernel keeps answering, other apps keep working, and the audit log says what happened. The spike had no limits on the host side. This ticket adds them and proves each one with a conformance row.

**Blocked by:** 04

**Status:** in-review

Each box is a conformance row. A row that asserts a block has a control.

- [x] A frame larger than the limit stops the process, and the kernel never buffers more than the limit. The audit log has a protocol violation event.
- [x] A frame that is not JSON, and a frame with an unknown shape, stop the process the same way.
- [x] Output on the standard output with no line end does not grow the memory of the kernel past the frame limit.
- [x] A flood on the standard error stops at a size cap. The log file on the host does not grow past it.
- [x] A busy loop in a guest does not delay the kernel. The health call of the kernel stays inside its budget during the loop, and another app still answers.
- [x] A guest that allocates memory without end is killed by its limit. The process row records the exit reason.
- [x] A guest that creates processes without end stops at the process limit.
- [x] More concurrent capability calls than the limit are refused with an error code. The calls inside the limit still succeed.
- [x] A guest that sends valid calls faster than its rate limit gets an error code for the excess. The calls of another app keep their latency during the flood.
- [x] An `invoke` that never returns ends with an error when its time limit passes.
- [x] A workspace has a limit on running processes and a limit on stored bundle bytes. Reaching either one refuses the next start or the next upload.
- [x] The host has a limit on running processes across all workspaces. The kernel refuses new bundles and new app data when free space on its data volume is under the limit. Each has a test.
- [x] After any of the stops above, a second app in the same workspace still passes the capability rows.
- [x] Unit. The codec and the limits have tests for each boundary value, and `pnpm check` is green.
- [x] Live. The conformance suite for the container driver reports no FAIL and no UNPROVEN on CI with the new rows.
- [x] Perf. The health call of the kernel is measured during the busy loop, the memory balloon, the output flood, and the call flood. Its 95th percentile is under the budget in `spec.md`.

## Decisions already made

- Limits travel in `ProcessLimits` and the kernel sets them. A guest cannot raise them.
- A protocol violation always stops the process. The kernel does not try to resynchronize the channel.
