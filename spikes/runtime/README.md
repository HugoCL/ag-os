# Runtime driver spike

This directory is a throwaway prototype. It answers two questions before the kernel is designed. Can one driver interface run untrusted app code in two runtimes, with no access to the network, the host filesystem, host secrets, or other apps? What does each runtime cost per app? Nothing here is product code.

## What the spike contains

- `kernel/kernel.mjs` is a kernel stub. It grants capabilities, and `dispatch` is the only path to them.
- `harness/contract.d.ts` is the interface that both drivers implement.
- `drivers/docker` runs one container per app with no network, a read-only root, no Linux capabilities, and a non-root user. The only channel is stdin and stdout, which carry a Cap'n Web session.
- `drivers/workerd` runs one `workerd` process. A trusted supervisor worker loads each app as a dynamic worker through the Worker Loader binding with `globalOutbound: null`. A capability call goes from the app to the supervisor over Workers RPC, and from the supervisor to the kernel over HTTP on a unix socket.
- `harness/app/` is the guest app. The same two files run unmodified in both drivers.
- `harness/escape.mjs` is the escape and capability suite. `harness/bench.mjs` measures cost. `harness/limiter-probe.mjs` times a bare container.

## Reproduce the results

You need Node 26, pnpm, and a running Docker engine.

```sh
pnpm install
node harness/escape.mjs docker
node harness/escape.mjs workerd
node harness/bench.mjs both
node harness/limiter-probe.mjs <guest image tag from results/escape-docker.json>
```

Each command writes a JSON file to `results/`. The escape results record the host, a hash of each source file of the harness, the kernel stub, and the driver, and the identity of the image or binary that ran.

## Results

Measured on 2026-11-29 on one Apple silicon Mac: macOS 27.3, 10 cores, load average about 6, Node 26.7, workerd 2026-11-13, and Docker 29.4 on OrbStack with runc.

### Escape suite

| Driver | Pass | Fail | Unproven |
|---|---|---|---|
| docker | 46 | 0 | 0 |
| workerd | 38 | 0 | 0 |

A blocked network probe counts as a pass only when the same probe succeeds with the sandbox off. Every network probe has that control inside the same runtime with the network opened. All but one also have it on the host. The exception is the raw TCP connect through `cloudflare:sockets`, an API that Node does not have. The decoy server on the host counted no connection from a sandboxed app, read five seconds after the last probe.

The method has three limits. For a public target the suite sees only the guest's side, so a request that left without an answer would not show. A probe that times out counts as blocked and is not cancelled. The two read-only filesystem rows have no control and pass only on the `EROFS` error.

Nine rows exist only for docker: two writes to the read-only filesystem, the user id, Linux capabilities, `no-new-privileges`, seccomp, container removal, and two rows that write garbage to the guest's stdout. The `cloudflare:sockets` row exists only for workerd. The workerd driver has no test of hostile traffic on its channel.

The suite runs one cooperative guest app plus a few hostile inputs: bundle paths that try to leave the code directory, garbage on the container's stdout, SQL that tries to reach another file, and calls to methods outside a capability.

### Cost per app

| | workerd isolate | Docker container |
|---|---|---|
| Cold start, median of 60 | 2.7 ms (1.9 to 4.3) | 119.9 ms (111.6 to 130.6) |
| Driver start plus first app | 41.2 ms (38.8 to 47.3) | 185.0 ms (175.8 to 270.5) |
| Call into the app | 0.1 ms | 0.1 ms |
| Call that uses one capability | 0.2 ms | 0.3 ms |
| Memory per idle app | 2.1 MiB | 17.6 MiB |

How to read these numbers:

- Cold start is `spawn()` plus the first `ping`, checked for the right answer. The run had three rounds of 20 spawns per driver, alternating between drivers, with 0 errors.
- For scale, a container that only runs `/bin/true` took a median of 116.0 ms from create to removal, and one that boots Node and exits took 126.7 ms, over 10 runs each. The probe times the whole `docker run` command, removal included, so it does not isolate what bounds the cold start.
- The isolate cold start is a load into a `workerd` process that is already running. The spike did not profile what bounds it.
- The two memory figures are different kinds of number. The isolate figure is the marginal growth of the `workerd` process RSS per added app, over 50 apps, in a process that may still cache earlier stopped apps. The container figure is the median `docker stats` value over 10 idle containers, which leaves out engine overhead outside the container's cgroup.
- Neither side was tuned, and there is no warm pool. The Linux numbers are below.

## Findings for the kernel design

1. One interface fits both runtimes on the paths that the suite exercises. Grants, revocation, the audit log, and per-app SQLite state live in the kernel, so a driver only carries calls.
2. `workerd` alone is not a sufficient boundary. Its README says that `workerd` "is not a hardened sandbox" and that possibly malicious code must run inside a secure sandbox such as a virtual machine. The isolate driver needs a second boundary around its `workerd` process. The spike did not test one, and it does not establish that a runc container is enough.
3. Cap'n Web works as the capability protocol on stdio. The transport is about 30 lines. The workerd driver does not use Cap'n Web, and the spike tried no guest that is not JavaScript.
4. Raw SQL as a capability needs denial inside SQLite. `DatabaseSync.setAuthorizer` with `SQLITE_DENY` for `SQLITE_ATTACH` blocked both `ATTACH` and `VACUUM INTO`. `DatabaseSync` is synchronous and the stub sets no time or result limit, so a slow query from one app would block the kernel process. The spike did not test that.
5. The kernel must validate what crosses the boundary in both directions. Two cases showed up. A row object from `node:sqlite` has a null prototype, Cap'n Web could not serialize it, and the host process crashed during development. An independent review also found that the docker driver wrote bundle files to paths that the guest bundle chose, which let a bundle key such as `../../x` create a host file. Both drivers now reject such keys before they write anything. SQL BLOB and integer values are not normalized.
6. `workerd` has no call that unloads a dynamic worker or cancels a running invocation. The isolate of a stopped app stays cached until `workerd` evicts it. Its capabilities are already unregistered by then.
7. Both unix sockets of the workerd driver are unauthenticated. Any process of the same user could call the kernel with another app's process id, or invoke an app through the supervisor. The container driver does not have this problem, because the pipe identifies the process.
8. The host side has no resource limits of its own. The stdio transport buffers a guest line of any length, and guest stderr goes to a host file without a size cap. The container's memory limit covers neither.
9. The workerd driver passes `--experimental` to `workerd serve`. The spike did not test whether the Worker Loader binding needs the flag.

### Linux

Measured on 2026-11-29 on one x86_64 virtual machine: Ubuntu 22.04, kernel 6.8.0-1060-aws, 8 cores, 31 GiB, load average about 0.3, Node 26.13.1, workerd 2026-11-13, and Docker 29.9.2 with runc on cgroup v2. The files are in `results/linux/`. The Mac files in `results/` are unchanged.

| Driver | Pass | Fail | Unproven |
|---|---|---|---|
| docker | 43 | 0 | 3 |
| workerd | 38 | 0 | 0 |

The three unproven docker rows are `net fetch-host-decoy`, `net tcp-host-decoy`, and `net decoy-saw-no-sandbox-traffic`. Their control reaches the decoy through `host.docker.internal`, a name that Docker defines on a Mac and not on Linux. The control failed, so the block proves nothing there. The other network rows, which use public targets, passed with their controls.

The docker suite first hung on Linux. `docker rm -f` waits until the engine has drained the stdout of the container, and the driver called it with `execFileSync`, which stopped the process that drains. The driver now calls it without blocking.

| | workerd isolate | Docker container |
|---|---|---|
| Cold start, median of 60 | 5.8 ms (5.1 to 6.4) | 168.6 ms (161.2 to 253.6) |
| Driver start plus first app, median of 3 | 45.1 ms (43.6 to 54.6) | 260.8 ms (256.4 to 269.4) |
| Call into the app, median of 3 rounds of 200 | 0.3 ms (0.2 to 0.5) | 0.2 ms (0.2 to 0.3) |
| Call that uses one capability, median of 3 rounds of 200 | 0.6 ms (0.5 to 0.6) | 0.4 ms (0.4 to 0.4) |
| Memory per idle app, median of 3 | 2.0 MiB (2.0 to 2.0) | 17.5 MiB (17.5 to 17.5) |

The run had the same three alternating rounds and 0 errors. A container that only runs `/bin/true` took a median of 121.8 ms (106.5 to 127.9) and one that boots Node and exits took 145.4 ms (138.0 to 168.3), over 10 runs each, so most of the container cold start is the engine and not the guest. Nothing was tuned and nothing was profiled, so these numbers give the order of magnitude on this machine and no more. The results hold on Linux: the isolate starts about 30 times faster and takes about a ninth of the memory.

`spikes/isolate-boundary/` puts workerd inside a second boundary, runs it under gVisor, and answers the resource questions below.

## What the spike does not prove

- A microVM runtime. `spikes/isolate-boundary/` covers Linux, runc, and gVisor.
- Resource exhaustion of disk and message size. `spikes/isolate-boundary/` covers CPU, memory, and 500 isolates.
- Hostile protocol traffic beyond one garbage test, and cancellation of a call that is already running.
- Cap'n Web between the kernel and `workerd`.
- Guests written in a language other than JavaScript.
