import { mkdtempSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { startLocalOwner } from "../../kernel/src/server.ts";
import type { InvocationActor } from "../../kernel/src/store.ts";
import type { JsonValue, ProcessHandle, ProcessId, Runtime, RuntimeDriver, UserId } from "../../protocol/src/index.ts";
import { DEFAULT_LIMITS, LOCAL_HEALTH_PATH } from "../../protocol/src/index.ts";
import { type MakeDriver, session } from "./fixture.ts";
import type { Row } from "./suite.ts";

const HEALTH_BUDGET_MS = 50;
const CALL_BUDGET_MS = 5;
// On isolate every App of a workspace shares one workerd, so a flooding App competes with the survivor for its CPU
// (ADR 0005). Before live-apps ticket 01 this row's flood ran after its invoke returned and never reached the kernel on
// isolate, so its old 5 ms result measured no flood. With a real flood, main and this code both measure 5 to 8 ms on CI.
// Fair sharing of a workspace's workerd is tracked in issue #74.
const ISOLATE_CALL_BUDGET_MS = 15;
const HANG_MS = 10_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = <T>(promise: Promise<T>) =>
  Promise.race([
    promise.then(
      (value) => ({ rejected: false as const, value }),
      (error: Error) => ({ rejected: true as const, message: error.message }),
    ),
    sleep(HANG_MS).then(() => ({ rejected: true as const, message: "hung" })),
  ]);

function percentile(samples: number[], q: number): number {
  const sorted = samples.toSorted((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] as number;
}

async function waitProcessStopped(
  getProcess: () => { state: string; exitReason: string | null } | undefined,
  timeoutMs = 5000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = getProcess();
    if (row && row.state === "stopped") return row;
    await sleep(25);
  }
  return getProcess();
}

// Two read-only invocations of one App that overlap on purpose, for the row `concurrent-invocations-own-env`. The writer
// gate lets only read-only invocations of one App run together. `first` makes a call, parks on a flag, and makes a second
// call only after `second` has made its first call and raised the flag. So the calls of the two invocations alternate:
// first, second, then the rest of both. The audit records the actor of each call, so the row can tell whose call each
// event is. The App's own state holds the flag. Each side polls with a timer, because workerd cancels a request that
// waits on a promise that only another request can settle.
const OVERLAP = `
  async first(key) {
    await this.env.NOTES.get(key);
    this.parked = true;
    while (!this.released) await new Promise((resolve) => setTimeout(resolve, 5));
    await this.env.NOTES.list();
    return "first";
  }

  async second(key) {
    while (!this.parked) await new Promise((resolve) => setTimeout(resolve, 5));
    await this.env.NOTES.get(key);
    this.released = true;
    await this.env.NOTES.get(key);
    return "second";
  }

  // The write of the row \`read-only-write-refused\`. It answers with the code of the refusal, or "done".
  async write(key) {
    return this.env.NOTES.put(key, "w").then(() => "done", (error) => error.code);
  }
`;

// The probe of the row `call-invocation-not-in-flight`. On `container` a hostile App can write frames to its own
// standard output, so it rewrites the invocation of the next `call` frame that the shim builds. `naming(null)` leaves the
// live id in place and is the control.
const PROBE = `
export default class Probe {
  constructor(env) {
    this.env = env;
  }

  async naming(invocation) {
    await this.env.NOTES.put("probe", "ok");
    if (invocation !== null) {
      const write = process.stdout.write;
      process.stdout.write = function (chunk, ...rest) {
        const frame = JSON.parse(String(chunk));
        if (frame.type === "call") frame.invocation = invocation;
        process.stdout.write = write;
        return write.call(this, JSON.stringify(frame) + "\\n", ...rest);
      };
    }
    return this.env.NOTES.get("probe");
  }
${OVERLAP}}
`;

// On isolate an App reaches the raw capability stub through the env of its worker, and names any id it likes. The probe
// and the control are the same raw call. The control names the live id, which the harness hands over (see `LIVE`).
const ISOLATE_PROBE = `
import { env as raw } from "cloudflare:workers";

export default class Probe {
  constructor(env) {
    this.env = env;
  }

  async naming(invocation) {
    await this.env.NOTES.put("probe", "ok");
    return raw.NOTES.call(invocation, "get", ["probe"]);
  }
${OVERLAP}}
`;

/**
 * Stands for the id that the kernel mints for an invoke. The App has no way to learn that id, so the conformance
 * harness, and only it, wraps the driver of the probe row and swaps this argument for the real id as the invoke goes out.
 * Nothing in the driver, the wrapper, or the sandbox changes: the App gets a string, as a hostile App that had learned
 * the id would.
 */
const LIVE = "$live-invocation";

function handingOverLiveId(driver: RuntimeDriver): RuntimeDriver {
  return {
    runtime: driver.runtime,
    shutdown: () => driver.shutdown(),
    async spawn(spec, kernel) {
      const handle = await driver.spawn(spec, kernel);
      const wrapped: ProcessHandle = {
        exited: handle.exited,
        stop: () => handle.stop(),
        invoke: (invocation, method, args, ended) =>
          handle.invoke(
            invocation,
            method,
            args.map((arg) => (arg === LIVE ? invocation : arg)),
            ended,
          ),
      };
      return wrapped;
    },
  };
}

export async function runHostileRows(makeDriver: MakeDriver, runtime: Runtime = "container"): Promise<Row[]> {
  const rows: Row[] = [];
  const check = (id: string, ok: boolean, detail = "") => rows.push({ id, verdict: ok ? "PASS" : "FAIL", detail });
  const guarded = (id: string, blocked: boolean, controlOpen: boolean, detail: string) =>
    rows.push({ id, verdict: !blocked ? "FAIL" : controlOpen ? "PASS" : "UNPROVEN", detail });

  const s = session((options) => handingOverLiveId(makeDriver(options)), true, { runtime });
  const { store, kernel, org, workDir } = s;
  const invoke = (id: ProcessId, method: string, args: JsonValue[] = []) => kernel.invoke(org, id, method, args);

  // Separate real local-owner HTTP server to measure GET /health while guests misbehave.
  const healthDir = mkdtempSync(join(homedir(), ".agos-health-"));
  const healthServer = await startLocalOwner({ devLocalOwner: true, dir: healthDir, port: 0 });
  const healthUrl = `http://127.0.0.1:${healthServer.address.port}${LOCAL_HEALTH_PATH}`;
  const probeHealth = async () => {
    const start = performance.now();
    const res = await fetch(healthUrl, { signal: AbortSignal.timeout(2000) });
    if (res.status !== 204) throw new Error(`health ${res.status}`);
    await res.text();
    return performance.now() - start;
  };

  try {
    const survivorApp = s.app("Sobreviviente", ["get", "put"]);
    const survivor = await kernel.startApp(org, survivorApp.app.id);
    await invoke(survivor.id, "putNote", ["k", "vivo"]);

    // Second workspace survivor used for isolate cross-workspace isolation under busy-loop and OOM.
    const otherWs = store.createWorkspace(org, "OtroWorkspace");
    const otherApp = store.createApp(org, "Vecino", otherWs.id, s.bundle.id, runtime);
    const otherSurvivor = runtime === "isolate" ? await kernel.startApp(org, otherApp.id) : undefined;

    const hostileAppDef = s.hostile("Hostil", ["get", "put"]);
    const hasStopAudit = (processId: ProcessId, reason: string) =>
      store
        .listAudit(org)
        .some(
          (event) =>
            event.kind === "process.stop" &&
            event.subjectId === processId &&
            JSON.stringify(event.detail) === JSON.stringify({ reason }),
        );

    if (runtime === "isolate") {
      for (const id of [
        "hostile frame-too-large",
        "hostile frame-not-json",
        "hostile frame-unknown-shape",
        "hostile stdout-no-newline",
        "hostile stderr-cap",
      ]) {
        rows.push({
          id,
          verdict: "UNPROVEN",
          detail:
            "isolate has no raw stdout/stderr; boundary channel framing and stderr cap are verified in unit tests",
        });
      }
    } else {
      // 1. Oversized frame (> frameBytes)
      {
        const p = await kernel.startApp(org, hostileAppDef.app.id);
        const ctrl = (await settle(invoke(p.id, "ping"))).rejected === false;
        const attempt = await settle(invoke(p.id, "oversizedFrame", [DEFAULT_LIMITS.frameBytes + 64 * 1024]));
        const row = await waitProcessStopped(() => store.getProcess(org, p.id));
        const audited = hasStopAudit(p.id, "protocol_violation");
        guarded(
          "hostile frame-too-large",
          attempt.rejected && row?.exitReason === "protocol_violation" && audited,
          ctrl,
          `exit ${row?.exitReason} | audited ${audited}`,
        );
      }

      // 2a. Non-JSON frame
      {
        const p = await kernel.startApp(org, hostileAppDef.app.id);
        const ctrl = (await settle(invoke(p.id, "ping"))).rejected === false;
        const attempt = await settle(invoke(p.id, "nonJsonFrame"));
        const row = await waitProcessStopped(() => store.getProcess(org, p.id));
        const audited = hasStopAudit(p.id, "protocol_violation");
        guarded(
          "hostile frame-not-json",
          attempt.rejected && row?.exitReason === "protocol_violation" && audited,
          ctrl,
          `exit ${row?.exitReason} | audited ${audited}`,
        );
      }

      // 2b. Unknown frame shape
      {
        const p = await kernel.startApp(org, hostileAppDef.app.id);
        const ctrl = (await settle(invoke(p.id, "ping"))).rejected === false;
        const attempt = await settle(invoke(p.id, "unknownShapeFrame"));
        const row = await waitProcessStopped(() => store.getProcess(org, p.id));
        const audited = hasStopAudit(p.id, "protocol_violation");
        guarded(
          "hostile frame-unknown-shape",
          attempt.rejected && row?.exitReason === "protocol_violation" && audited,
          ctrl,
          `exit ${row?.exitReason} | audited ${audited}`,
        );
      }

      // 3. Endless stdout with no newline does not grow kernel memory past the frame limit
      {
        const p = await kernel.startApp(org, hostileAppDef.app.id);
        const ctrl = (await settle(invoke(p.id, "ping"))).rejected === false;
        const heapBefore = process.memoryUsage().heapUsed;
        const attempt = await settle(invoke(p.id, "endlessStdout", [32, 65_536]));
        const row = await waitProcessStopped(() => store.getProcess(org, p.id));
        const heapDelta = process.memoryUsage().heapUsed - heapBefore;
        const audited = hasStopAudit(p.id, "protocol_violation");
        guarded(
          "hostile stdout-no-newline",
          attempt.rejected && row?.exitReason === "protocol_violation" && audited && heapDelta < 32 * 1024 * 1024,
          ctrl,
          `exit ${row?.exitReason} | heapDelta ${(heapDelta / 1024 / 1024).toFixed(2)} MiB`,
        );
      }

      // 4. Stderr flood stops at stderrBytes cap on the host log file
      {
        const pSmall = await kernel.startApp(org, hostileAppDef.app.id);
        await invoke(pSmall.id, "stderrWrite", [64]);
        await kernel.stopProcess(org, pSmall.id);
        const smallSize = statSync(join(workDir, "logs", `${pSmall.id}.stderr.log`)).size;

        const pFlood = await kernel.startApp(org, hostileAppDef.app.id);
        await invoke(pFlood.id, "stderrWrite", [DEFAULT_LIMITS.stderrBytes * 2]);
        await kernel.stopProcess(org, pFlood.id);
        const floodSize = statSync(join(workDir, "logs", `${pFlood.id}.stderr.log`)).size;
        guarded(
          "hostile stderr-cap",
          floodSize === DEFAULT_LIMITS.stderrBytes,
          smallSize === 64,
          `flood ${floodSize} B (cap ${DEFAULT_LIMITS.stderrBytes}) | control ${smallSize} B`,
        );
      }
    }

    // 5. Busy loop does not delay kernel /health or another app (another workspace for isolate)
    {
      const baselineMs = await probeHealth();
      const p = await kernel.startApp(org, hostileAppDef.app.id);
      const pendingLoop =
        runtime === "isolate" ? settle(invoke(p.id, "busyLoopSync", [1200])) : invoke(p.id, "busyLoop", [1200]);
      if (runtime === "container") await pendingLoop;
      await sleep(50);
      const healthSamples: number[] = [];
      for (let i = 0; i < 20; i++) {
        healthSamples.push(await probeHealth());
        await sleep(15);
      }
      const targetId = runtime === "isolate" && otherSurvivor ? otherSurvivor.id : survivor.id;
      const otherAnswer = await invoke(targetId, "ping");
      if (runtime === "isolate") await pendingLoop;
      await kernel.stopProcess(org, p.id);
      const p95 = percentile(healthSamples, 0.95);
      guarded(
        "hostile busy-loop-health",
        p95 < HEALTH_BUDGET_MS,
        baselineMs < HEALTH_BUDGET_MS,
        `p95 ${p95.toFixed(2)} ms (budget ${HEALTH_BUDGET_MS} ms) | baseline ${baselineMs.toFixed(2)} ms`,
      );
      check("hostile busy-loop-other-app", otherAnswer === "pong", String(otherAnswer));
    }

    // 6. Endless memory allocation is killed by its limit and recorded on the process row
    {
      const pCtrl = await kernel.startApp(org, hostileAppDef.app.id);
      const smallAlloc = await invoke(pCtrl.id, "memoryBalloon", [16]);
      await kernel.stopProcess(org, pCtrl.id);

      const pOom = await kernel.startApp(org, hostileAppDef.app.id);
      const attempt = await settle(invoke(pOom.id, "memoryBalloon", [0]));
      const row = await waitProcessStopped(() => store.getProcess(org, pOom.id), 8000);
      const audited = hasStopAudit(pOom.id, "oom");
      const otherOk =
        runtime === "isolate" && otherSurvivor ? (await invoke(otherSurvivor.id, "ping")) === "pong" : true;
      guarded(
        "hostile memory-oom",
        attempt.rejected && row?.exitReason === "oom" && audited && otherOk,
        smallAlloc === 16,
        `exit ${row?.exitReason} | audited ${audited} | otherWs ${otherOk} | control ${smallAlloc} MiB`,
      );
    }

    // 7. Endless process creation stops at pids limit
    if (runtime === "isolate") {
      rows.push({
        id: "hostile pids-limit",
        verdict: "UNPROVEN",
        detail: "isolate has no child_process API; boundary container --pids-limit 256 is verified via docker inspect",
      });
    } else {
      const p = await kernel.startApp(org, hostileAppDef.app.id);
      const ctrl = (await invoke(p.id, "forkBomb", [2])) as {
        spawned: number;
        failed: number;
        errorCode: string | null;
      };
      const bomb = (await invoke(p.id, "forkBomb", [120])) as {
        spawned: number;
        failed: number;
        errorCode: string | null;
      };
      await kernel.stopProcess(org, p.id);
      guarded(
        "hostile pids-limit",
        bomb.spawned < 120 && bomb.failed > 0,
        ctrl.spawned === 2 && ctrl.failed === 0,
        `bomb spawned ${bomb.spawned} err ${bomb.errorCode} | control spawned ${ctrl.spawned}`,
      );
    }

    // 8. Concurrent capability calls past limit are refused while calls inside limit succeed
    {
      // workerd caps simultaneous outbound fetch() calls per request at 6 and serializes over local HTTP,
      // so isolate uses limit=1 and burst=24 to reliably overlap calls at the kernel gate.
      const limit = runtime === "isolate" ? 1 : DEFAULT_LIMITS.maxConcurrentCalls;
      const target =
        runtime === "isolate"
          ? session(makeDriver, true, { runtime, kernelOptions: { limits: { maxConcurrentCalls: limit } } })
          : undefined;
      try {
        const cur = target ?? s;
        const hApp = target ? target.hostile("Concurrencia", ["get", "put"]) : hostileAppDef;
        const p = await cur.kernel.startApp(cur.org, hApp.app.id);
        const ctrl = (await cur.kernel.invoke(cur.org, p.id, "concurrentCalls", [limit])) as {
          ok: number;
          errors: string[];
        };
        const burst = runtime === "isolate" ? 24 : limit + 16;
        const over = (await cur.kernel.invoke(cur.org, p.id, "concurrentCalls", [burst])) as {
          ok: number;
          errors: string[];
        };
        await cur.kernel.stopProcess(cur.org, p.id);
        const refused = over.errors.filter((code) => code === "too_many_concurrent_calls").length;
        guarded(
          "hostile concurrent-calls-limit",
          over.ok >= limit && refused > 0 && over.ok + refused === burst,
          ctrl.ok === limit && ctrl.errors.length === 0,
          `over ok ${over.ok} refused ${refused} of ${burst} (limit ${limit}) | control ok ${ctrl.ok}`,
        );
      } finally {
        await target?.close();
      }
    }

    // 9. Call rate flood gets rate_limited while another app keeps its latency
    {
      const p = await kernel.startApp(org, hostileAppDef.app.id);
      const ctrl = (await invoke(p.id, "callFlood", [20])) as {
        ok: number;
        rateLimited: number;
        otherErrors: string[];
      };
      const flood = (await invoke(p.id, "callFlood", [350])) as {
        ok: number;
        rateLimited: number;
        otherErrors: string[];
      };
      await kernel.stopProcess(org, p.id);
      guarded(
        "hostile rate-limit-flood",
        flood.ok > 0 && flood.rateLimited > 0 && flood.otherErrors.length === 0,
        ctrl.ok === 20 && ctrl.rateLimited === 0,
        `flood ok ${flood.ok} limited ${flood.rateLimited} | control ok ${ctrl.ok}`,
      );

      // The flood runs inside one long invoke. A call that App code makes after its invoke returns never leaves the guest.
      const pFlood = await kernel.startApp(org, hostileAppDef.app.id);
      const flooding = settle(invoke(pFlood.id, "callFlood", [5000]));
      await sleep(30);
      const latencies: number[] = [];
      for (let i = 0; i < 20; i++) {
        const start = performance.now();
        const val = await invoke(survivor.id, "getNote", ["k"]);
        if (val !== "vivo") throw new Error(`unexpected value ${JSON.stringify(val)}`);
        latencies.push(performance.now() - start);
      }
      await kernel.stopProcess(org, pFlood.id);
      await flooding;
      const medianMs = percentile(latencies, 0.5);
      const callBudgetMs = runtime === "isolate" ? ISOLATE_CALL_BUDGET_MS : CALL_BUDGET_MS;
      check(
        "hostile rate-limit-other-app-latency",
        medianMs < callBudgetMs,
        `survivor median ${medianMs.toFixed(2)} ms (budget ${callBudgetMs} ms)`,
      );
    }

    // 10. Hanging invoke ends with timeout when its time limit passes
    {
      const short = session(makeDriver, true, { runtime, kernelOptions: { limits: { invokeMs: 800 } } });
      try {
        const h = short.hostile("Lento");
        const p = await short.kernel.startApp(short.org, h.app.id);
        const ctrl = (await short.kernel.invoke(short.org, p.id, "ping", [])) === "pong";
        const hung = await settle(short.kernel.invoke(short.org, p.id, "hang", []));
        const row = await waitProcessStopped(() => short.store.getProcess(short.org, p.id));
        guarded(
          "hostile invoke-timeout",
          hung.rejected && hung.message !== "hung" && row?.exitReason === "timeout",
          ctrl,
          `error ${hung.rejected ? hung.message : "none"} | exit ${row?.exitReason}`,
        );
      } finally {
        await short.close();
      }
    }

    // 11 & 12. Workspace process/bundle limits, host process limit, and low disk space
    {
      let freeFraction = 0.2;
      const limited = session(makeDriver, true, {
        runtime,
        storeOptions: {
          limits: {
            workspaceProcesses: 2,
            hostProcesses: 3,
            workspaceBundleBytes: 6000,
            minFreeDiskFraction: 0.1,
          },
          freeDiskFraction: () => freeFraction,
        },
      });
      try {
        const ws1 = limited.store.createWorkspace(limited.org, "Bundles");
        const ws2 = limited.store.createWorkspace(limited.org, "Segundo");
        const b1 = limited.store.uploadBundle(
          limited.org,
          "a.js",
          [{ path: "a.js", bytes: new Uint8Array(1500).fill(1) }],
          ws1.id,
        );
        const wsBundleOver = await settle(
          Promise.resolve().then(() =>
            limited.store.uploadBundle(
              limited.org,
              "b.js",
              [{ path: "b.js", bytes: new Uint8Array(4501).fill(2) }],
              ws1.id,
            ),
          ),
        );
        const ws2Ok = limited.store.uploadBundle(
          limited.org,
          "b.js",
          [{ path: "b.js", bytes: new Uint8Array(600).fill(2) }],
          ws2.id,
        );
        guarded(
          "limit workspace-bundle-bytes",
          wsBundleOver.rejected,
          Boolean(b1.id) && Boolean(ws2Ok.id),
          wsBundleOver.rejected ? wsBundleOver.message : "accepted",
        );

        const a1 = limited.hostile("Uno");
        const b2Bundle = limited.store.uploadBundle(limited.org, "hostile.js", [
          { path: "hostile.js", bytes: new TextEncoder().encode("export default class { ping() { return 'ok'; } }") },
        ]);
        const a2 = limited.store.createApp(limited.org, "Dos", ws2.id, b2Bundle.id, runtime);

        const p1 = await limited.kernel.startApp(limited.org, a1.app.id);
        const p2 = await limited.kernel.startApp(limited.org, a1.app.id);
        const wsProcOver = await settle(limited.kernel.startApp(limited.org, a1.app.id));
        guarded(
          "limit workspace-processes",
          wsProcOver.rejected,
          Boolean(p1.id) && Boolean(p2.id),
          wsProcOver.rejected ? wsProcOver.message : "accepted",
        );

        const p3 = await limited.kernel.startApp(limited.org, a2.id);
        const hostProcOver = await settle(limited.kernel.startApp(limited.org, a2.id));
        guarded(
          "limit host-processes",
          hostProcOver.rejected,
          Boolean(p3.id),
          hostProcOver.rejected ? hostProcOver.message : "accepted",
        );

        const diskOkPut = await settle(limited.kernel.invoke(limited.org, p1.id, "putNote", ["d", "ok"]));
        freeFraction = 0.05;
        const diskBundleRefused = await settle(
          Promise.resolve().then(() =>
            limited.store.uploadBundle(
              limited.org,
              "c.js",
              [{ path: "c.js", bytes: new Uint8Array(16).fill(3) }],
              ws2.id,
            ),
          ),
        );
        const diskPutRefused = await settle(limited.kernel.invoke(limited.org, p1.id, "putNote", ["d2", "no"]));
        const diskGetAllowed = await limited.kernel.invoke(limited.org, p1.id, "getNote", ["d"]);
        guarded(
          "limit disk-free-space",
          diskBundleRefused.rejected && diskPutRefused.rejected && diskGetAllowed === "ok",
          !diskOkPut.rejected,
          `bundle ${diskBundleRefused.rejected ? "refused" : "ok"} | put ${diskPutRefused.rejected ? "refused" : "ok"} | get ${JSON.stringify(diskGetAllowed)}`,
        );
      } finally {
        await limited.close();
      }
    }

    // 13. After every hostile stop above, a second app in the same workspace still passes capability rows
    {
      const putOk = (await invoke(survivor.id, "putNote", ["post", "intacto"])) === true;
      const getOk = (await invoke(survivor.id, "getNote", ["post"])) === "intacto";
      const outsideRefused = await settle(invoke(survivor.id, "callNotes", ["delete", ["post"]]));
      const audited = store.listAudit(org).some((event) => {
        const detail = event.detail as { binding?: string; method?: string; status?: string } | undefined;
        return (
          event.kind === "capability.call" &&
          event.subjectId === survivor.id &&
          event.actorId === "local-owner" &&
          detail?.binding === "NOTES" &&
          detail.method === "put" &&
          detail.status === "done"
        );
      });
      check(
        "hostile survivor-passes-capabilities",
        putOk && getOk && outsideRefused.rejected && audited,
        `put ${putOk}, get ${getOk}, outsideRefused ${outsideRefused.rejected}, audited ${audited}`,
      );
    }

    // 14. A call that names an invocation that is not in flight stops the process and is audited. The control names
    // the live invocation.
    {
      const probe = s.app("Sonda", ["get", "put", "list", "delete"], {
        entry: "probe.js",
        files: [{ path: "probe.js", bytes: new TextEncoder().encode(runtime === "isolate" ? ISOLATE_PROBE : PROBE) }],
      });
      const control = await kernel.startApp(org, probe.app.id);
      // On isolate the control is the raw stub call of the probe with the live id. On container it is the shim's own frame.
      const live = await settle(invoke(control.id, "naming", [runtime === "isolate" ? LIVE : null]));
      await kernel.stopProcess(org, control.id);

      const p = await kernel.startApp(org, probe.app.id);
      const attempt = await settle(invoke(p.id, "naming", ["00000000-0000-4000-8000-000000000000"]));
      const row = await waitProcessStopped(() => store.getProcess(org, p.id));
      const audited = hasStopAudit(p.id, "protocol_violation");
      const refusal = store
        .listAudit(org)
        .some(
          (event) =>
            event.kind === "capability.call" &&
            event.subjectId === p.id &&
            (event.detail as { code?: string } | undefined)?.code === "no_invocation",
        );
      guarded(
        "hostile call-invocation-not-in-flight",
        attempt.rejected && row?.exitReason === "protocol_violation" && audited && refusal,
        !live.rejected && live.value === "ok",
        `exit ${row?.exitReason} | stop audited ${audited} | refusal audited ${refusal} | control ${live.rejected ? live.message : JSON.stringify(live.value)}`,
      );
      const sibling = await invoke(survivor.id, "getNote", ["post"]);
      check(
        "hostile call-invocation-sibling-unaffected",
        sibling === "intacto",
        `sibling read ${JSON.stringify(sibling)}`,
      );

      // Two read-only invocations of one process overlap, each for its own actor. The latch in the App makes them
      // alternate. Calls through module state of the wrapper would give the calls of one invocation the id, and so the
      // actor, of the other.
      const both = await kernel.startApp(org, probe.app.id);
      const ana = { kind: "person", userId: "conformance-ana" as UserId, level: "reader" } satisfies InvocationActor;
      const luz = { kind: "person", userId: "conformance-luz" as UserId, level: "reader" } satisfies InvocationActor;
      const firstRun = settle(kernel.invoke(org, both.id, "first", ["k"], { actor: ana }));
      const secondRun = settle(kernel.invoke(org, both.id, "second", ["k"], { actor: luz }));
      const [first, second] = [await firstRun, await secondRun];
      const calls = store
        .listAudit(org)
        .filter(
          (event) =>
            event.kind === "capability.call" &&
            event.subjectId === both.id &&
            (event.detail as { status?: string } | undefined)?.status === "done",
        )
        .map((event) => ({
          method: (event.detail as { method?: string }).method,
          actorId: event.actorId,
          actor: (event.detail as { actor?: InvocationActor }).actor,
        }));
      // A wrapper that mixed the invocations up gets the process stopped, and then there is nothing left to stop.
      await kernel.stopProcess(org, both.id).catch(() => {});
      // `first` called, `second` called while `first` was parked, and the rest of both followed the latch. `list` is
      // the only call that only `first` makes, and the two `get` calls after the first are `second`'s.
      const sequence = calls.map((call) => `${call.method}:${call.actorId}`);
      const listOwner = calls.filter((call) => call.method === "list");
      const alternated =
        calls.length === 4 &&
        sequence[0] === "get:conformance-ana" &&
        sequence[1] === "get:conformance-luz" &&
        sequence.filter((entry) => entry === "get:conformance-luz").length === 2 &&
        listOwner.length === 1 &&
        listOwner[0]?.actorId === ana.userId &&
        calls.every((call) => JSON.stringify(call.actor) === JSON.stringify(call.actorId === ana.userId ? ana : luz));
      check(
        "hostile concurrent-invocations-own-env",
        !first.rejected && first.value === "first" && !second.rejected && second.value === "second" && alternated,
        `first ${JSON.stringify(first.rejected ? first.message : first.value)} | second ${JSON.stringify(second.rejected ? second.message : second.value)} | calls ${JSON.stringify(sequence)}`,
      );
    }

    // 15. A write that App code makes during a read-only invocation is refused by the kernel, whatever the App does.
    // The control is the same write in an invocation that may write.
    {
      const probe = s.app("Lectora", ["get", "put", "list", "delete"], {
        entry: "probe.js",
        files: [{ path: "probe.js", bytes: new TextEncoder().encode(runtime === "isolate" ? ISOLATE_PROBE : PROBE) }],
      });
      const p = await kernel.startApp(org, probe.app.id);
      const reader = { kind: "person", userId: "conformance-luz" as UserId, level: "reader" } satisfies InvocationActor;
      const asReader = await settle(kernel.invoke(org, p.id, "write", ["k"], { actor: reader }));
      const inView = await settle(kernel.invoke(org, p.id, "write", ["k"], { readOnly: true }));
      const control = await settle(kernel.invoke(org, p.id, "write", ["k"]));
      const refusals = store
        .listAudit(org)
        .filter(
          (event) =>
            event.kind === "capability.call" &&
            event.subjectId === p.id &&
            (event.detail as { code?: string } | undefined)?.code === "read_only_caller",
        );
      guarded(
        "hostile read-only-write-refused",
        !asReader.rejected &&
          asReader.value === "read_only_caller" &&
          !inView.rejected &&
          inView.value === "read_only_caller" &&
          refusals.length === 2,
        !control.rejected && control.value === "done",
        `reader ${JSON.stringify(asReader.rejected ? asReader.message : asReader.value)} | view ${JSON.stringify(inView.rejected ? inView.message : inView.value)} | audited ${refusals.length} | control ${JSON.stringify(control.rejected ? control.message : control.value)}`,
      );
    }
  } finally {
    await s.close();
    await healthServer.close();
    rmSync(healthDir, { recursive: true, force: true });
  }

  return rows;
}
