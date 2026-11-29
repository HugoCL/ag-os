# Second boundary around workerd

A throwaway prototype for ticket 02 of the kernel spine. It puts the workerd driver of `spikes/runtime/` inside a container, reaches the supervisor through it in two ways, runs both under gVisor, and answers the resource questions that the runtime spike left open. It has no unit tests. Do not turn it into product code. Ticket 06 builds the isolate driver against `docs/architecture.md`.

The decision is in [ADR 0005](../../docs/adr/0005-workerd-inside-a-second-boundary.md): variant A, under gVisor in production.

## Variants

`AGOS_VARIANT` selects one.

| Variant | Channel between the kernel and the supervisor | Runtime |
|---|---|---|
| `a` | The standard input and output of the container. `relay.mjs`, a Node process inside the container, turns JSON lines into HTTP on a unix socket that never leaves the container. | runc |
| `b` | Two unix sockets in a directory that the host shares with the container. No relay. | runc |
| `a-gvisor` | As `a`. | runsc |
| `b-gvisor` | As `b`. | runsc with `--host-uds=all` |

Every variant runs the container with the flags of the container driver: `--network none --read-only --cap-drop ALL --security-opt no-new-privileges --pids-limit 256 --memory 1g --cpus 1`, a `noexec` tmpfs on `/tmp`, and a user that is not root.

## Reproduce

Linux, Docker, Node 26, and `pnpm install` in `spikes/runtime/`. The gVisor variants need a `runsc` runtime in `/etc/docker/daemon.json`, and `b-gvisor` needs a second entry named `runsc-uds` with `"runtimeArgs": ["--host-uds=all"]`.

```sh
AGOS_VARIANT=a node escape.mjs        # escape rows, about 1 minute
AGOS_VARIANT=a node experiments.mjs   # resource questions, about 2 minutes
AGOS_VARIANT=a node bench.mjs         # cost, about 1 minute
```

Each command writes a JSON file to `results/`.

## Results

Measured on 2026-11-29 on one x86_64 virtual machine: Ubuntu 22.04, kernel 6.8.0-1060-aws, 8 cores, 31 GiB, load average about 0.3, Node 26.13.1, workerd 2026-11-13, Docker 29.9.2 on cgroup v2, runc, and gVisor release 20261116.

### Escape rows

| Variant | workerd rows | Stand-in rows | Fail | Unproven |
|---|---|---|---|---|
| `a` | 38 pass | 8 pass | 0 | 0 |
| `b` | 38 pass | 8 pass | 0 | 0 |
| `a-gvisor` | 38 pass | 8 pass | 0 | 0 |
| `b-gvisor` | 38 pass | 8 pass | 0 | 0 |

The workerd rows are the rows of the spike suite, run against workerd inside the boundary.

The stand-in is a plain Node process inside the same container. It stands for a guest that escaped from workerd. It runs five network rows, two host file rows, and one host secret row. Each row has a control, which is the same probe in the same image with `--network host`, the host directory mounted, and the secret in the environment. The control always runs under runc, so that it shows the probe works and not that gVisor also blocks it. All four variants are acceptable by the rule of the decision record.

The stand-in rows do not cover the shared directory of variant B. A process with the flags of variant B wrote a file and a symlink to `/etc/passwd` into that directory, and both appeared on the host. The suite prints the file as a note for `b` and `b-gvisor`, not as a row, and the symlink is one manual run.

gVisor installed without trouble. Its default hides host unix sockets inside a bind mount, in both directions, so variant B does not start under it. `--host-uds=all` turns that protection off.

### Resource questions

Every answer was the same in all four variants. The files are `results/experiments-*.json`.

| Question | Answer | What ran |
|---|---|---|
| Does the Worker Loader binding work without `--experimental`? | No. workerd exits at start. | It logs "Worker loader bindings are an experimental feature ... You must run workerd with `--experimental`". |
| What happens to the other apps when one app runs a busy loop? | They stop. | One app ran `for (;;) {}`. A second app that had answered in 1 ms gave no answer in 5 s. A new app could not load in 5 s. workerd stayed alive and never interrupted the loop in the 15 s of the run. |
| What happens when one app allocates memory without end? | The kernel of the host kills the workerd process, and every app of the workspace goes with it. | With `--memory 1g` the app held 896 MiB. The next 128 MiB got the process a SIGKILL from the cgroup, with `CONSTRAINT_MEMCG` in the kernel log. workerd itself set no limit. |
| Can the config of workerd limit the CPU or the memory of one dynamic worker? | No. | `workerd.capnp` 1.20261113.1 has no CPU or memory limit for a worker. The loader accepted `limits: { cpuMs: 50 }`, the option of the Cloudflare platform, and a 2000 ms loop still ran for 2002 ms. |
| Can anything stop one running dynamic worker without stopping the workerd process? | No. | The loader binding has `get` and `load`. The stub has `getEntrypoint` and `getDurableObjectClass`. Neither has an unload or an abort. After the driver forgot an app, the loader still served its id. |
| Do 500 loaded apps still answer? | Yes, given the memory. | With `--memory 4g`, 500 apps loaded with 0 errors in 3.3 to 5.5 s, all 500 answered a ping, and all 500 still held their own value. They used 1027 to 1072 MiB. With `--memory 1g` the process was OOM-killed between app 478 and app 498. |

So the unit that a driver can limit and stop is the workerd process of a workspace, through the container around it. The busy loop is the worst case: nothing ends it, and `--cpus 1` only keeps it from the rest of the host. The driver needs a deadline on its own calls and must restart the container when one passes.

### Cost

Five rounds per variant, each with a new container, 0 errors. The files are `results/bench-*.json`. Each cell is the median and the range.

| | `a` | `b` | `a-gvisor` | `b-gvisor` |
|---|---|---|---|---|
| Start of the container until the supervisor answers, n=5 | 254 ms (241 to 270) | 204 ms (191 to 251) | 413 ms (374 to 430) | 244 ms (229 to 256) |
| First app in that new workerd, n=5 | 13.3 ms (11.9 to 14.5) | 7.7 ms (7.2 to 10.7) | 16.8 ms (16.2 to 18.7) | 11.2 ms (10.5 to 14.2) |
| Next app in the same workerd, n=100 | 8.2 ms (6.8 to 14.4) | 5.7 ms (5.1 to 7.5) | 12.0 ms (9.0 to 25.2) | 8.9 ms (7.0 to 15.9) |
| One call into a loaded app, n=5 rounds of 200 | 1.2 ms (1.1 to 1.4) | 0.2 ms (0.2 to 0.3) | 1.3 ms (1.1 to 1.5) | 0.8 ms (0.6 to 1.0) |
| Memory of the idle container, n=5 | 26.9 MiB (26.9 to 27.0) | 10.5 MiB (10.4 to 10.5) | 38.5 MiB (38.2 to 38.6) | 20.6 MiB (20.5 to 20.7) |
| Memory added by each app, n=5 | 2.0 MiB (2.0 to 2.0) | 2.0 MiB (2.0 to 2.0) | 2.0 MiB (2.0 to 2.1) | 2.0 MiB (2.0 to 2.0) |

How to read these numbers:

- The start of the first app in a new workerd process is the first two rows added: 269 ms (255 to 283) for `a`, 212 ms (198 to 262) for `b`, 430 ms (390 to 449) for `a-gvisor`, and 256 ms (240 to 270) for `b-gvisor`.
- The container bounds that start, not workerd. On the same machine a container that only runs `/bin/true` takes 122 ms, and workerd on the host starts and serves its first app in 45 ms. A workspace pays the start once.
- Variant A costs about 16 MiB and 1 ms per call more than variant B. That is the Node relay, which the memory figure includes. A smaller relay would cost less. The prototype did not try one.
- Memory is `docker stats` of the container. The figure per app is the growth from 21 to 71 loaded apps, divided by 50. The 500-app run gave the same 2.0 MiB. The app is 30 lines and holds one value, so a real app costs more.
- Nothing was tuned or profiled. One machine, one day. The numbers give the order of magnitude.

## What the prototype does not prove

- Anything about an escape from V8. The stand-in assumes one and shows what the boundary then holds.
- An escape from runc or from gVisor.
- A microVM runtime.
- Hostile traffic from the relay or from workerd to the kernel. The channel carries the JSON of the spike, not the guest protocol.
- Limits on disk and on message size.
- macOS. Docker there runs a Linux virtual machine, so variant B would cross a file share that this run did not test.
