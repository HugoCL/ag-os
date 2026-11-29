import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { createContainerDriver } from "../../driver-container/src/driver.ts";
import { policyBounds } from "../../kernel/src/policy.ts";
import { startLocalOwner } from "../../kernel/src/server.ts";
import { DEFAULT_LIMITS, LOCAL_HEALTH_PATH, localOwnerConfig } from "../../protocol/src/index.ts";
import { session, sqliteSession } from "./fixture.ts";
import { healthDuringSql } from "./sqlite-health.ts";

// Budgets from .scratch/kernel-spine/spec.md.
const BUDGETS = { dispatch: 1, call: 5, coldStart: 1000, sqlite: 5, health: 50 };
const HEALTH_P95_BUDGET = 50;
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

async function time(runs: number, warmup: number, body: () => unknown) {
  for (let index = 0; index < warmup; index++) await body();
  const samples: number[] = [];
  for (let index = 0; index < runs; index++) {
    const start = performance.now();
    await body();
    samples.push(performance.now() - start);
  }
  return summary(samples);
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

const makeDriver = (options: { sandbox: boolean; workDir: string }) => createContainerDriver({ runtime, ...options });
const bounds = policyBounds({});
bounds.maximum.maxCallsPerSecond = 100_000;
const unthrottled = { storeOptions: { bounds } };
const coreBench = session(makeDriver, true, unthrottled);
const sqlite = sqliteSession(makeDriver, unthrottled);
const bench = session(makeDriver, true);
const healthDir = mkdtempSync(join(homedir(), ".agos-bench-health-"));
const healthServer = await startLocalOwner({ devLocalOwner: true, dir: healthDir, port: 0 });
const healthUrl = `http://127.0.0.1:${healthServer.address.port}${LOCAL_HEALTH_PATH}`;

try {
  const { app } = coreBench.app("Banco");
  const hostile = bench.hostile("Hostil");
  const warm = await coreBench.kernel.startApp(coreBench.org, app.id);
  await coreBench.kernel.invoke(coreBench.org, warm.id, "putNote", ["k", "v"]);
  const database = await sqlite.kernel.startApp(sqlite.org, sqlite.app("Banco SQL").id);
  const health = await healthDuringSql(makeDriver);
  assert.deepEqual(health.result, { status: "error", code: "sql_timeout" });
  assert.ok(health.recovered);

  const results = {
    dispatch: await time(5000, 500, () => coreBench.store.dispatch(coreBench.org, warm.id, "NOTES", "get", ["k"])),
    call: await time(500, 50, () => coreBench.kernel.invoke(coreBench.org, warm.id, "getNote", ["k"])),
    coldStart: await time(10, 1, async () => {
      const cold = await coreBench.kernel.startApp(coreBench.org, app.id);
      await coreBench.kernel.invoke(coreBench.org, cold.id, "ping", []);
      await coreBench.kernel.stopProcess(coreBench.org, cold.id);
    }),
    sqlite: await time(500, 50, async () => {
      assert.deepEqual(await sqlite.call(database.id, "query", "SELECT 1 AS n"), { status: "done", value: [{ n: 1 }] });
    }),
    health: summary(health.samples),
  };

  // Warm up /health before measuring under hostile workloads.
  await probeHealth(healthUrl, 5, 0);

  // 1. Health during busy loop
  const busyProc = await bench.kernel.startApp(bench.org, hostile.app.id);
  await bench.kernel.invoke(bench.org, busyProc.id, "busyLoop", [1500]);
  await sleep(30);
  const healthBusyLoop = await probeHealth(healthUrl, 40, 15);
  await bench.kernel.stopProcess(bench.org, busyProc.id);

  // 2. Health during memory balloon (until OOM)
  const oomProc = await bench.kernel.startApp(bench.org, hostile.app.id);
  const balloon = bench.kernel.invoke(bench.org, oomProc.id, "memoryBalloon", [0]).catch(() => {});
  const healthMemoryBalloon = await probeHealth(healthUrl, 40, 10);
  await balloon;

  // 3. Health during output flood (stderr flood + endless stdout)
  const outProc = await bench.kernel.startApp(bench.org, hostile.app.id);
  const flood = bench.kernel
    .invoke(bench.org, outProc.id, "stderrWrite", [DEFAULT_LIMITS.stderrBytes * 2])
    .catch(() => {});
  const healthOutputFlood = await probeHealth(healthUrl, 40, 5);
  await flood;
  await bench.kernel.invoke(bench.org, outProc.id, "endlessStdout", [32, 65_536]).catch(() => {});

  // 4. Health during capability call flood
  const callProc = await bench.kernel.startApp(bench.org, hostile.app.id);
  await bench.kernel.invoke(bench.org, callProc.id, "startCallFlood", [1500]);
  await sleep(20);
  const healthCallFlood = await probeHealth(healthUrl, 40, 15);
  await bench.kernel.stopProcess(bench.org, callProc.id);

  const labels = {
    dispatch: "kernel dispatch (kv get, in process)",
    call: "container app invoke with one kv call",
    coldStart: "container cold start to first ping",
    sqlite: "container app query SELECT 1",
    health: "HTTP health during slow SQL",
  };
  const healthResults = {
    healthBusyLoop: ["kernel /health during busy loop (p95)", healthBusyLoop],
    healthMemoryBalloon: ["kernel /health during memory balloon (p95)", healthMemoryBalloon],
    healthOutputFlood: ["kernel /health during output flood (p95)", healthOutputFlood],
    healthCallFlood: ["kernel /health during call flood (p95)", healthCallFlood],
  } as const;

  console.log(`runtime ${runtime}, node ${process.version}`);
  console.log(
    "| metric | median ms | p95 ms | min..max ms | runs | budget ms | verdict |\n|---|---|---|---|---|---|---|",
  );
  for (const key of Object.keys(results) as (keyof typeof results)[]) {
    const r = results[key];
    const isP95 = key === "health";
    const verdict = (isP95 ? r.p95 : r.median) < BUDGETS[key] ? "within" : "OVER";
    console.log(
      `| ${labels[key]} | ${r.median.toFixed(3)} | ${r.p95.toFixed(3)} | ${r.min.toFixed(3)}..${r.max.toFixed(3)} | ${r.runs} | < ${BUDGETS[key]} (${isP95 ? "p95" : "median"}) | ${verdict} |`,
    );
    if (verdict === "OVER") process.exitCode = 1;
  }
  for (const [label, r] of Object.values(healthResults)) {
    const verdict = r.p95 < HEALTH_P95_BUDGET ? "within" : "OVER";
    console.log(
      `| ${label} | ${r.median.toFixed(3)} | ${r.p95.toFixed(3)} | ${r.min.toFixed(3)}..${r.max.toFixed(3)} | ${r.runs} | < ${HEALTH_P95_BUDGET} (p95) | ${verdict} |`,
    );
    if (verdict === "OVER") process.exitCode = 1;
  }
} finally {
  await coreBench.close();
  await sqlite.close();
  await bench.close();
  await healthServer.close();
  rmSync(healthDir, { recursive: true, force: true });
}
