Reviewed HEAD `192c8eb`; no edits or reruns. Paths below are relative to `spikes/runtime/`, except `.audit/`.

1. Statuses, in the original review’s bullet order:

   | Original section | Status of each finding |
   |---|---|
   | 1 | fixed, open, open, open, open, documented, documented |
   | 2 | fixed, documented, documented, documented, documented |
   | 3 | documented, fixed, fixed, documented |
   | 4 | fixed, fixed, documented, fixed, fixed, documented |
   | 5 | fixed, fixed, fixed, fixed, fixed, open, fixed |

   Open findings:

   - **1.2:** `harness/app/probes.js:19`, `:39`, `:53` still classify a missing response marker as blocked. Successful outbound access without that marker can pass; the decoy counter covers only the decoy destinations.
   - **1.3:** `harness/app/probes.js:11` still returns blocked on timeout without cancellation. Waiting five seconds (`harness/escape.mjs:347`) does not establish that outstanding operations finished.
   - **1.4:** `harness/escape.mjs:223` now requires `EROFS`, but neither write has a successful sandbox-off control. UID permissions could still prevent the same write after removing read-only restrictions.
   - **1.5:** `harness/escape.mjs:274` adds a separate host SQLite control, not the same capability with its authorizer disabled. Any capability rejection still satisfies the negative side at `:286`.
   - **5.6:** `.audit/bootstrap.tsv:5` still provides no extraction-cost or feasibility evidence for the own-kernel recommendation. Approval at `:7` establishes the decision, not that evidence.

2. **Every number in both tables matches the committed JSON after rounding:** escape counts **46/0/0** and **40/0/0**, both sets of **60** cold starts and their ranges, driver-start timings and ranges, call timings, and **2.1/17.6 MiB** (`README.md:36`, `:37`, `:49–53`; `results/bench-both.json:19–113`).

   Remaining unsupported claims:

   - `README.md:26`: “every source file” is false. Both escape JSON source inventories omit the shared `drivers/validate-spec.mjs` (`results/escape-docker.json:14`, `results/escape-workerd.json:12`).
   - `README.md:58`: **116.0/126.7 ms over 10 runs** matches `results/limiter-probe.json:10`, but does not establish that Node boot does not bound startup. Whole-command timings include removal and do not isolate Node’s contribution.
   - `README.md:30`: JSON records **Darwin 27.3.0**, not the macOS product version; OrbStack and runc are not recorded in the results (`results/bench-both.json:4`, `:108`).

3. **New evidence gap:** workerd receives a hostile-output PASS (`results/escape-workerd.json:175`) although its stdout is ignored (`drivers/workerd/index.mjs:101`). The new probe writes stdout garbage (`harness/app/probes.js:103`); it never injects malformed traffic into workerd’s RPC/HTTP transport. That PASS provides no hostile-protocol coverage for workerd.

Verdict: the README’s tables are accurate, but its provenance and startup-causality claims still exceed the committed evidence.