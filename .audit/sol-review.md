Static review only; no files changed and no spike rerun. Runtime paths below are relative to `spikes/runtime/`.

**1. False passes and unprobed paths**

- `drivers/docker/index.mjs:41` — No probe submits traversal paths in `spec.files`; the host writes the untrusted bundle before Docker provides any isolation.
- `harness/app/probes.js:19` — HTTP/TCP access counts as blocked when the response lacks a marker; a request can reach its destination and exfiltrate data without receiving that marker.
- `harness/app/probes.js:11` — Timeout means “blocked” without cancelling the operation; `escape.mjs:174` checks decoy hits before outstanding operations are necessarily finished.
- `harness/escape.mjs:195` — Both read-only write rows lack positive controls; `/escape.txt` could remain unwritable because UID 65534 lacks permission even with the read-only restriction removed.
- `harness/escape.mjs:247` — Any `ATTACH` rejection passes, without demonstrating successful attachment through the same capability with its authorizer disabled.
- `harness/escape.mjs:266` — “stop invoke-rejects” tests the handle’s local flag; it does not establish that a workerd guest or an already-running invocation stopped.
- `harness/escape.mjs:27` — Only the cooperative harness app runs; malformed stdio frames, direct capability-binding calls, supervisor impersonation and guest-created subprocesses are unprobed.

**2. Real holes in the drivers or kernel**

- `drivers/docker/index.mjs:43` — A bundle key containing enough `../` segments writes outside `codeDir`, allowing host-user file creation or overwrite before the container starts.
- `drivers/workerd/index.mjs:88` — Any same-user process reaching the Unix socket can supply another process’s ID and dispatch its capabilities; the supervisor socket additionally accepts unauthenticated invocation requests (`supervisor.js:48`).
- `kernel/kernel.mjs:57` — Guest SQL executes synchronously without execution or result limits; an unbounded recursive query blocks the shared kernel regardless of the guest container’s CPU limit.
- `drivers/docker/transport.mjs:13` — Guest stdout accumulates in unbounded host buffers, while `drivers/docker/index.mjs:57` writes unlimited stderr to host disk; container memory limits contain neither allocation.
- `drivers/workerd/index.mjs:147` — `stop()` only removes registration and metadata; it sends no cancellation to workerd, leaving already-running guest execution outside its lifecycle control.

**3. Unsupported benchmark claims**

- `harness/bench.mjs:107` — Workerd’s memory baseline follows 21 stopped apps whose workers may remain cached; the reported 2.1 MiB is a marginal RSS delta over that history, not an established independent per-app footprint.
- `README.md:53` — “Container creation bounds” startup relies on an unsaved five-run comparison; similar `/bin/true` latency does not isolate container creation from Docker CLI, attachment and scheduling costs.
- `README.md:45` — “First app after the driver starts” includes `createDriver()` itself (`bench.mjs:80`), including workerd startup or Docker image inspection/build.
- `README.md:48` — The memory figures use different accounting boundaries and exclude different shared costs; they do not establish a comparable total host cost per app, despite the caveat at line 55.

The displayed numerical summaries otherwise match `bench-both.json`.

**4. Wrong, overclaimed or missing README conclusions**

- `README.md:3` — The framing of “no ambient authority” omits the Docker bundle traversal and grants guests readable image files, writable `/tmp`, and subprocess execution (`drivers/docker/index.mjs:51`).
- `README.md:61` — The recommendation to use “the container boundary” exceeds this experiment: the quoted upstream requirement names a secure sandbox such as a VM, while this spike establishes neither runc’s sufficiency nor the combined deployment.
- `README.md:60` — “One interface fits” establishes selected happy paths, not the contract: SQL BLOBs are not JSON values, yet the kernel returns them without normalization (`kernel/kernel.mjs:57`, `harness/contract.d.ts:24`).
- `README.md:66` — The impersonation finding omits the supervisor socket, which also permits another same-user process to invoke guest methods; the problem extends beyond forging kernel calls.
- `README.md:38` — “Each network probe” having two controls is inaccurate: `tcp-sockets-api-decoy` explicitly skips the host control (`harness/escape.mjs:75`).
- `README.md:72` — Missing limitations include hostile bundle installation, hostile protocol traffic, cancellation/in-flight revocation, and authentication of both workerd control sockets.

**5. Weak evidence and premature decisions in the trail**

- `.audit/bootstrap.tsv:9` — “Zero ambient authority” and “one channel” are broader than the 40 rows establish; those rows never exercise bundle traversal or hostile transport behavior.
- `.audit/bootstrap.tsv:11` — “Only granted capabilities” similarly exceeds testing of one cooperative app and selected APIs.
- `.audit/bootstrap.tsv:8` — “Each network probe” having both controls contradicts the explicit sockets-API exception; the log also generalizes the control requirement beyond what filesystem rows implement.
- `.audit/bootstrap.tsv:13` — The startup-limiter conclusion has no retained samples, exact command or environment record, so its evidence cannot be independently inspected.
- `.audit/bootstrap.tsv:15` — Choosing the tested container boundary as the required workerd wrapper is premature without establishing that boundary’s security properties.
- `.audit/bootstrap.tsv:5` — The own-kernel recommendation cites a canvas; the retained measurements quantify source size and matching lines, not the cost or feasibility of extracting runtime-independent interfaces.
- `.audit/bootstrap.tsv:12` — Results lack source hashes and Docker image identity; `drivers/docker/index.mjs:14` silently reuses an existing mutable image tag, weakening attribution to the reviewed driver files.

**Owner’s first three checks**

1. Docker bundle paths escaping `codeDir` before sandbox startup.
2. Network verdicts that confuse missing responses with blocked outbound access.
3. Host-side SQL, stdout and stderr paths that bypass guest resource limits.