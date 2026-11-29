# 0005. workerd runs inside a second boundary

Status. Accepted. Ticket 02 of the kernel spine chose the boundary with the prototype in `spikes/isolate-boundary/`.

## Context

The README of workerd says that workerd "is not a hardened sandbox" and that possibly malicious code must run inside a secure sandbox such as a virtual machine. The spike ran workerd directly on the host. An isolate with `globalOutbound: null` passed every probe of the escape suite. The suite did not test what happens after an escape from V8.

## Decision

The isolate driver puts each workerd process inside a second boundary, and one workerd process serves one workspace only. An escape then reaches one workspace and a sandbox with no network and no credentials. Inside that workspace the attacker can act as any of its isolate apps, because they share the process. The kernel accepts a call on a channel only for a process that it started on that channel, so the attacker cannot act as a container app or as an app of another workspace. A person who needs an app kept apart from the rest of its workspace after an escape runs it as a container.

A boundary is acceptable when a plain process inside it, which stands in for a guest that escaped from workerd, passes the network, host file, and host secret rows of the container suite. runc is the weakest boundary that ag-os supports. A production deployment should choose gVisor or a microVM runtime, because a container shares the kernel of the host.

## The boundary

The boundary is a container with the flags of the container driver, and the kernel reaches the supervisor through the standard input and output of that container. This is variant A of the prototype. A small relay inside the container passes the messages to workerd over a unix socket that never leaves the container.

The prototype also ran variant B, a unix socket in a directory that the host shares with the container. Both variants passed all 46 rows under runc and under gVisor: the 38 workerd rows of the spike suite, and 8 rows where a plain process inside the container tried the network, the host files, and the host secret, each with a control. Variant B is faster and smaller, and it is rejected for three reasons.

- It gives an escaped guest a host directory to write into. A process inside the container put a file and a symlink there, and both appeared on the host. The kernel would have to treat that directory as hostile.
- workerd must run as the user of the kernel, because a unix socket only accepts a peer that may write to it. Variant A runs it as `nobody`.
- gVisor hides host unix sockets by default. Variant B needs `--host-uds=all`, which turns a protection of gVisor off.

Variant A leaves one channel, a pipe that the kernel already has to parse as hostile input.

## What runc leaves exposed

Under runc, workerd makes its system calls straight to the kernel of the host, filtered by the default seccomp profile of Docker. A guest that escapes from V8 can attack that kernel. One kernel bug that the profile does not cover gives it the host, with every workspace and the kernel of ag-os. The flags remove the network, the capabilities, and the files, and they do nothing about that.

So runc is for one person on their own machine who runs apps they chose. A deployment that runs apps from people it does not trust sets the runtime to gVisor, which answers the system calls of the guest in a process of its own, or to a microVM runtime, which gives the guest its own kernel. The upstream text asks for a virtual machine. The prototype ran gVisor and did not run a microVM.

## What it costs

One x86_64 Linux machine, five rounds, median and range. `spikes/isolate-boundary/README.md` has the method.

| | workerd on the host | Variant A, runc | Variant A, gVisor |
|---|---|---|---|
| First app in a new workerd | 45 ms (44 to 55) | 269 ms (255 to 283) | 430 ms (390 to 449) |
| Next app in the same workerd | 5.8 ms (5.1 to 6.4) | 8.2 ms (6.8 to 14.4) | 12.0 ms (9.0 to 25.2) |
| One call into an app | 0.3 ms (0.2 to 0.5) | 1.2 ms (1.1 to 1.4) | 1.3 ms (1.1 to 1.5) |
| Idle memory | not measured | 26.9 MiB | 38.5 MiB |
| Memory per app | 2.0 MiB | 2.0 MiB | 2.0 MiB |

A workspace pays the start once, when its first isolate app starts. The start of the container bounds it. The relay of the prototype is a Node process and accounts for about 16 MiB and 1 ms per call.

## One app cannot be limited or stopped alone

Open-source workerd has no limit on the CPU or the memory of one dynamic worker, and no way to stop one. The prototype ran each case.

- An app in a busy loop stopped every other app of its workspace. Nothing ended the loop.
- An app that allocated without end got the whole workerd process killed at the memory limit of the container.
- The loader accepted a CPU limit and did not enforce it. It has no unload.
- workerd refuses the loader binding without `--experimental`.

The unit that the isolate driver limits, stops, and restarts is therefore the workerd process of a workspace. The limits are the memory and CPU limits of its container. To stop one app, the driver forgets it and refuses its calls. Its memory comes back when the process restarts. The driver puts a deadline on each call and restarts the container when a call passes it, because that is the only way to end a busy loop. A restart costs the first-app time above, and every isolate app of the workspace loses its memory state. A person who needs an app with its own limits runs it as a container.

A container of 1 GiB held about 480 small apps. 500 apps loaded and answered in 4 GiB.

## Still unproven

- An escape from V8, from runc, or from gVisor. The prototype assumed the first and tested what the boundary then holds.
- A microVM runtime.
- Hostile traffic from the relay to the kernel.
- The relay written as something smaller than a Node process.
- macOS, where Docker already runs inside a Linux virtual machine.
