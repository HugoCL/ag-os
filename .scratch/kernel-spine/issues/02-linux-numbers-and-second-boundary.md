# 02: Measure the spike on Linux and choose the second boundary around workerd

**What to build:** A decision, with its evidence. The README of workerd says that workerd is not a hardened sandbox, so the isolate driver must put each workerd process inside a second boundary. This ticket finds out which boundary works, how the kernel reaches the supervisor through it, and what it costs. It also reruns the spike on Linux, where it has never run. The code is a throwaway prototype in `spikes/`, built the way the Prototype playbook of the `poteto-mode` skill describes.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] The spike suites and the bench ran on Linux. The results are in `spikes/runtime/results/linux/`, and the Mac results are unchanged. The spike README gained the Linux numbers.
- [x] A prototype in `spikes/isolate-boundary/` runs workerd inside a container that has the flags of the container driver. One switch selects the variant.
  - [x] Variant A reaches the supervisor through the standard input and output of the container.
  - [x] Variant B reaches the supervisor through a unix socket in a directory that the host shares with the container.
  - [x] Variant C runs variant A or B under gVisor. If gVisor cannot be installed on the machine, the README says why.
- [x] Each variant ran the workerd rows of the spike escape suite. The README has the pass, fail, and unproven counts for each.
- [x] In each variant, a plain process inside the boundary stands in for a guest that escaped from workerd. It ran the network, host file, and host secret rows of the container suite. A variant is acceptable only when that process passes them.
- [x] The README answers these with a run, not with a guess.
  - [x] Does the Worker Loader binding work without `--experimental`?
  - [x] What happens to the other apps in the same workerd process when one app runs a busy loop?
  - [x] What happens when one app allocates memory without end?
  - [x] Can the config of workerd limit the CPU or the memory of one dynamic worker?
  - [x] Can anything stop one running dynamic worker without stopping the workerd process?
  - [x] Do 500 loaded apps still answer?
- [x] `docs/adr/0005-workerd-inside-a-second-boundary.md` names the chosen variant, the numbers, and what is still unproven. The open questions table in `docs/architecture.md` is up to date.
- [x] Unit. None. The prototype is throwaway, and its README says so.
- [x] Live. The output of each variant is in the pull request.
- [x] Perf. The README reports the start time of the first app in a new workerd process, the start time of the next app in the same process, the memory of an idle workerd process, and the memory added by each app. Each number has its run count and its range.

## Decisions already made

- One workerd process serves one workspace only. Two workspaces never share one.
- runc is the weakest boundary that ag-os supports. The decision record recommends gVisor or a microVM runtime for production and says what runc leaves exposed.
- If one app cannot be limited or stopped alone, the decision record says so. Ticket 06 then treats the workerd process of a workspace as the unit that it restarts.
- Do not turn the prototype into product code. Ticket 06 builds the driver.
