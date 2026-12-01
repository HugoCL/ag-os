import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { createContainerDriver } from "../../driver-container/src/driver.ts";
import { createIsolateDriver } from "../../driver-isolate/src/driver.ts";
import { policyBounds } from "../../kernel/src/policy.ts";
import { startLocalOwner } from "../../kernel/src/server.ts";
import { DEFAULT_LIMITS, LOCAL_HEALTH_PATH, localOwnerConfig, type Runtime } from "../../protocol/src/index.ts";
import { session, sqliteSession } from "./fixture.ts";
import { healthDuringSql } from "./sqlite-health.ts";

// Budgets from .scratch/kernel-spine/spec.md.
const target: Runtime = process.argv[2] === "isolate" ? "isolate" : "container";
const HEALTH_P95_BUDGET = 10;
const BUDGETS =
  target === "isolate"
    ? { dispatch: 0.25, call: 4, warmWorkspaceStart: 30, newWorkspaceStart: 1000, sqlite: 4, health: HEALTH_P95_BUDGET }
    : { dispatch: 0.25, call: 2, coldStart: 500, sqlite: 4, health: HEALTH_P95_BUDGET };
const runtime = localOwnerConfig().containerRuntime;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function summary(samples: number[]) {
  const sorted = samples.toSorted((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] as number;
  return {
    median: at(0.5),
    p95: at(0.95),
    min: sorted[0] as number,
    max: sorted.at(-1) as number,
    runs: sorted.length,
  };
}

async function time<T>(runs: number, warmup: number, body: () => T | Promise<T>, cleanup?: (result: T) => unknown) {
  for (let index = 0; index < warmup; index++) {
    const result = await body();
    await cleanup?.(result);
  }
  const samples: number[] = [];
  for (let index = 0; index < runs; index++) {
    const start = performance.now();
    const result = await body();
    samples.push(performance.now() - start);
    await cleanup?.(result);
  }
  return summary(samples);
}

async function compareReads(label: string, reads: Record<"auto" | "manual", () => Promise<boolean>>, calls: number) {
  const medians = { auto: [] as number[], manual: [] as number[] };
  const failures = { auto: 0, manual: 0 };
  const repeats = 8;
  const warmup = calls / 10;
  for (let run = 0; run < repeats; run++) {
    const order = run % 2 === 0 ? (["auto", "manual"] as const) : (["manual", "auto"] as const);
    for (const approval of order) {
      const result = await time(calls, warmup, async () => {
        if (!(await reads[approval]())) failures[approval]++;
      });
      medians[approval].push(result.median);
    }
  }
  const auto = summary(medians.auto);
  const manual = summary(medians.manual);
  const gap = Math.abs(manual.median - auto.median);
  const noise = Math.min(auto.max - auto.min, manual.max - manual.min);
  const valid = failures.auto + failures.manual === 0 && gap <= noise;
  const format = (r: typeof auto) => `${r.median.toFixed(6)} (${r.min.toFixed(6)}..${r.max.toFixed(6)})`;
  console.log(
    `| ${label} | ${format(auto)} | ${format(manual)} | ${gap.toFixed(6)} | ${noise.toFixed(6)} | ${repeats} x ${calls} | ${failures.auto}/${failures.manual} of ${repeats * (calls + warmup)} per grant | ${valid ? "within" : "FAIL"} |`,
  );
  if (!valid) process.exitCode = 1;
}

async function probeHealth(url: string, runs: number, intervalMs: number) {
  const samples: number[] = [];
  for (let index = 0; index < runs; index++) {
    const start = performance.now();
    const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
    if (response.status !== 204) throw new Error(`health ${response.status}`);
    await response.text();
    samples.push(performance.now() - start);
    if (intervalMs > 0) await sleep(intervalMs);
  }
  return summary(samples);
}

const makeDriver =
  target === "isolate"
    ? (options: { sandbox: boolean; workDir: string }) => createIsolateDriver({ runtime, ...options })
    : (options: { sandbox: boolean; workDir: string }) => createContainerDriver({ runtime, ...options });
const bounds = policyBounds({});
bounds.maximum.maxCallsPerSecond = 100_000;
const unthrottled = { runtime: target, storeOptions: { bounds } };
const coreBench = session(makeDriver, true, unthrottled);
const sqlite = sqliteSession(makeDriver, unthrottled);
const bench = session(makeDriver, true, { runtime: target });
const healthDir = mkdtempSync(join(homedir(), ".agos-bench-health-"));
const healthServer = await startLocalOwner({ devLocalOwner: true, dir: healthDir, port: 0 });
const healthUrl = `http://127.0.0.1:${healthServer.address.port}${LOCAL_HEALTH_PATH}`;

try {
  const { app } = coreBench.app("Banco");
  const hostile = bench.hostile("Hostil");
  const warm = await coreBench.kernel.startApp(coreBench.org, app.id);
  assert.equal(await coreBench.kernel.invoke(coreBench.org, warm.id, "putNote", ["k", "v"]), true);
  const manualApp = coreBench.app("Banco manual", ["get", "put"], undefined, "manual").app;
  const manual = await coreBench.kernel.startApp(coreBench.org, manualApp.id);
  const pending = await coreBench.store.dispatch(coreBench.org, manual.id, "NOTES", "put", ["k", "v"]);
  assert.equal(pending.status, "pending");
  assert.equal((await coreBench.store.decideAction(coreBench.org, pending.actionId, "approve")).state, "applied");
  const database = await sqlite.kernel.startApp(sqlite.org, sqlite.app("Banco SQL").id);
  const health = await healthDuringSql(makeDriver, target);
  assert.deepEqual(health.result, { status: "error", code: "sql_timeout" });
  assert.ok(health.recovered);

  const common = {
    dispatch: await time(5000, 500, async () => {
      assert.deepEqual(await coreBench.store.dispatch(coreBench.org, warm.id, "NOTES", "get", ["k"]), {
        status: "done",
        value: "v",
      });
    }),
    call: await time(500, 50, async () => {
      assert.equal(await coreBench.kernel.invoke(coreBench.org, warm.id, "getNote", ["k"]), "v");
    }),
    sqlite: await time(500, 50, async () => {
      assert.deepEqual(await sqlite.call(database.id, "query", "SELECT 1 AS n"), { status: "done", value: [{ n: 1 }] });
    }),
    health: summary(health.samples),
  };

  const warmStartWs = target === "isolate" ? coreBench.store.createWorkspace(coreBench.org, "WarmStart") : undefined;
  const warmStartAnchorApp =
    warmStartWs !== undefined
      ? coreBench.store.createApp(coreBench.org, "Anchor", warmStartWs.id, coreBench.bundle.id, "isolate")
      : undefined;
  const warmStartAnchor =
    warmStartAnchorApp !== undefined
      ? await coreBench.kernel.startApp(coreBench.org, warmStartAnchorApp.id)
      : undefined;
  const startAndPing = async (appId: string) => {
    const process = await coreBench.kernel.startApp(coreBench.org, appId);
    assert.equal(await coreBench.kernel.invoke(coreBench.org, process.id, "ping", []), "pong");
    return process.id;
  };
  const stop = (processId: Awaited<ReturnType<typeof startAndPing>>) =>
    coreBench.kernel.stopProcess(coreBench.org, processId);
  const results: Record<string, { median: number; p95: number; min: number; max: number; runs: number }> =
    target === "isolate"
      ? {
          dispatch: common.dispatch,
          call: common.call,
          warmWorkspaceStart: await time(
            20,
            2,
            () => {
              assert.ok(warmStartAnchorApp);
              return startAndPing(warmStartAnchorApp.id);
            },
            stop,
          ),
          newWorkspaceStart: await time(
            10,
            1,
            async () => {
              const ws = coreBench.store.createWorkspace(coreBench.org, `Bench-${Math.random()}`);
              const wsApp = coreBench.store.createApp(coreBench.org, "First", ws.id, coreBench.bundle.id, "isolate");
              return startAndPing(wsApp.id);
            },
            stop,
          ),
          sqlite: common.sqlite,
          health: common.health,
        }
      : {
          dispatch: common.dispatch,
          call: common.call,
          coldStart: await time(10, 1, () => startAndPing(app.id), stop),
          sqlite: common.sqlite,
          health: common.health,
        };

  if (warmStartAnchor) await coreBench.kernel.stopProcess(coreBench.org, warmStartAnchor.id);

  // Warm up /health before measuring under hostile workloads.
  await probeHealth(healthUrl, 5, 0);

  // 1. Health during busy loop
  const busyProc = await bench.kernel.startApp(bench.org, hostile.app.id);
  const busyPending =
    target === "isolate"
      ? bench.kernel.invoke(bench.org, busyProc.id, "busyLoopSync", [1500]).catch(() => {})
      : bench.kernel.invoke(bench.org, busyProc.id, "busyLoop", [1500]);
  if (target === "container") await busyPending;
  await sleep(30);
  const healthBusyLoop = await probeHealth(healthUrl, 40, 15);
  if (target === "isolate") await busyPending;
  await bench.kernel.stopProcess(bench.org, busyProc.id);

  // 2. Health during memory balloon (until OOM)
  const oomProc = await bench.kernel.startApp(bench.org, hostile.app.id);
  const balloon = bench.kernel.invoke(bench.org, oomProc.id, "memoryBalloon", [0]).catch(() => {});
  const healthMemoryBalloon = await probeHealth(healthUrl, 40, 10);
  await balloon;

  // 3. Health during output flood (container only; isolate has no raw stdout/stderr)
  let healthOutputFlood: ReturnType<typeof summary> | undefined;
  if (target === "container") {
    const outProc = await bench.kernel.startApp(bench.org, hostile.app.id);
    const flood = bench.kernel
      .invoke(bench.org, outProc.id, "stderrWrite", [DEFAULT_LIMITS.stderrBytes * 2])
      .catch(() => {});
    healthOutputFlood = await probeHealth(healthUrl, 40, 5);
    await flood;
    await bench.kernel.invoke(bench.org, outProc.id, "endlessStdout", [32, 65_536]).catch(() => {});
  }

  // 4. Health during capability call flood
  // The flood runs inside one long invoke: a call that App code makes after its invoke returns never leaves the guest.
  const callProc = await bench.kernel.startApp(bench.org, hostile.app.id);
  const callsAudited = () =>
    bench.store
      .listAudit(bench.org)
      .filter((event) => event.kind === "capability.call" && event.subjectId === callProc.id).length;
  const callsBefore = callsAudited();
  let floodEnded = false;
  const flooding = bench.kernel
    .invoke(bench.org, callProc.id, "callFlood", [1_000_000])
    .catch(() => {})
    .finally(() => {
      floodEnded = true;
    });
  await sleep(20);
  const healthCallFlood = await probeHealth(healthUrl, 40, 15);
  const floodStillRunning = !floodEnded;
  const floodedCalls = callsAudited() - callsBefore;
  await bench.kernel.stopProcess(bench.org, callProc.id);
  await flooding;
  console.log(
    `call flood reached the kernel: ${floodedCalls} capability.call audit events, still running ${floodStillRunning}`,
  );
  assert.ok(floodStillRunning, "the call flood ended before the health probes did");
  assert.ok(floodedCalls > 50, `the call flood reached the kernel ${floodedCalls} times`);

  const labels: Record<string, string> = {
    dispatch: "kernel dispatch (kv get, in process)",
    call: `${target} app invoke with one kv call`,
    coldStart: "container cold start to first ping",
    warmWorkspaceStart: "isolate cold start in a running workspace",
    newWorkspaceStart: "isolate first app in a new workspace",
    sqlite: `${target} app query SELECT 1`,
    health: "HTTP health during slow SQL",
  };
  const healthResults: Array<[string, ReturnType<typeof summary>]> = [
    ["kernel /health during busy loop (p95)", healthBusyLoop],
    ["kernel /health during memory balloon (p95)", healthMemoryBalloon],
    ...(healthOutputFlood
      ? ([["kernel /health during output flood (p95)", healthOutputFlood]] as [string, ReturnType<typeof summary>][])
      : []),
    ["kernel /health during call flood (p95)", healthCallFlood],
  ];

  console.log(`target ${target}, runtime ${runtime}, node ${process.version}`);
  console.log(
    "| metric | median ms | p95 ms | min..max ms | runs | budget ms | verdict |\n|---|---|---|---|---|---|---|",
  );
  const budgets = BUDGETS as Record<string, number>;
  for (const key of Object.keys(results)) {
    const r = results[key] as ReturnType<typeof summary>;
    const budget = budgets[key] as number;
    const isP95 = key === "health";
    const verdict = (isP95 ? r.p95 : r.median) < budget ? "within" : "OVER";
    console.log(
      `| ${labels[key]} | ${r.median.toFixed(3)} | ${r.p95.toFixed(3)} | ${r.min.toFixed(3)}..${r.max.toFixed(3)} | ${r.runs} | < ${budget} (${isP95 ? "p95" : "median"}) | ${verdict} |`,
    );
    if (verdict === "OVER") process.exitCode = 1;
  }
  for (const [label, r] of healthResults) {
    const verdict = r.p95 < HEALTH_P95_BUDGET ? "within" : "OVER";
    console.log(
      `| ${label} | ${r.median.toFixed(3)} | ${r.p95.toFixed(3)} | ${r.min.toFixed(3)}..${r.max.toFixed(3)} | ${r.runs} | < ${HEALTH_P95_BUDGET} (p95) | ${verdict} |`,
    );
    if (verdict === "OVER") process.exitCode = 1;
  }
  console.log(
    "\n| read path | auto median (range) ms | manual median (range) ms | absolute gap ms | smaller range width ms | runs x reads per grant | incorrect reads auto/manual | verdict |\n|---|---|---|---|---|---|---|---|",
  );
  const dispatchRead = (id: typeof warm.id) => async () => {
    const result = await coreBench.store.dispatch(coreBench.org, id, "NOTES", "get", ["k"]);
    return result.status === "done" && result.value === "v";
  };
  const containerRead = (id: typeof warm.id) => async () =>
    (await coreBench.kernel.invoke(coreBench.org, id, "getNote", ["k"])) === "v";
  await compareReads(
    "kernel dispatch (kv get)",
    { auto: dispatchRead(warm.id), manual: dispatchRead(manual.id) },
    5000,
  );
  await compareReads(
    `${target} invoke (kv get)`,
    { auto: containerRead(warm.id), manual: containerRead(manual.id) },
    500,
  );
} finally {
  await coreBench.close();
  await sqlite.close();
  await bench.close();
  await healthServer.close();
  rmSync(healthDir, { recursive: true, force: true });
}
