import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { createContainerDriver } from "../../driver-container/src/driver.ts";
import { localOwnerConfig } from "../../protocol/src/index.ts";
import { session, sqliteSession } from "./fixture.ts";
import { healthDuringSql } from "./sqlite-health.ts";

// Budgets from .scratch/kernel-spine/spec.md.
const BUDGETS = { dispatch: 1, call: 5, coldStart: 1000, sqlite: 5, health: 50 };
const runtime = localOwnerConfig().containerRuntime;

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

const makeDriver = (options: { sandbox: boolean; workDir: string }) => createContainerDriver({ runtime, ...options });
const bench = session(makeDriver, true);
const sqlite = sqliteSession(makeDriver);
try {
  const { app } = bench.app("Banco");
  const warm = await bench.kernel.startApp(bench.org, app.id);
  assert.equal(await bench.kernel.invoke(bench.org, warm.id, "putNote", ["k", "v"]), true);
  const manualApp = bench.app("Banco manual", ["get", "put"], "manual").app;
  const manual = await bench.kernel.startApp(bench.org, manualApp.id);
  const pending = await bench.store.dispatch(bench.org, manual.id, "NOTES", "put", ["k", "v"]);
  assert.equal(pending.status, "pending");
  assert.equal((await bench.store.decideAction(bench.org, pending.actionId, "approve")).state, "applied");
  const database = await sqlite.kernel.startApp(sqlite.org, sqlite.app("Banco SQL").id);
  const health = await healthDuringSql(makeDriver);
  assert.deepEqual(health.result, { status: "error", code: "sql_timeout" });
  assert.ok(health.recovered);
  const results = {
    dispatch: await time(5000, 500, () => bench.store.dispatch(bench.org, warm.id, "NOTES", "get", ["k"])),
    call: await time(500, 50, () => bench.kernel.invoke(bench.org, warm.id, "getNote", ["k"])),
    coldStart: await time(10, 1, async () => {
      const cold = await bench.kernel.startApp(bench.org, app.id);
      await bench.kernel.invoke(bench.org, cold.id, "ping", []);
      await bench.kernel.stopProcess(bench.org, cold.id);
    }),
    sqlite: await time(500, 50, async () => {
      assert.deepEqual(await sqlite.call(database.id, "query", "SELECT 1 AS n"), { status: "done", value: [{ n: 1 }] });
    }),
    health: summary(health.samples),
  };
  const labels = {
    dispatch: "kernel dispatch (kv get, in process)",
    call: "container app invoke with one kv call",
    coldStart: "container cold start to first ping",
    sqlite: "container app query SELECT 1",
    health: "HTTP health during slow SQL",
  };
  console.log(`runtime ${runtime}, node ${process.version}`);
  console.log(
    "| metric | median ms | p95 ms | min..max ms | runs | budget ms | verdict |\n|---|---|---|---|---|---|---|",
  );
  for (const key of Object.keys(results) as (keyof typeof results)[]) {
    const r = results[key];
    const verdict = (key === "health" ? r.p95 : r.median) < BUDGETS[key] ? "within" : "OVER";
    console.log(
      `| ${labels[key]} | ${r.median.toFixed(3)} | ${r.p95.toFixed(3)} | ${r.min.toFixed(3)}..${r.max.toFixed(3)} | ${r.runs} | < ${BUDGETS[key]} | ${verdict} |`,
    );
    if (verdict === "OVER") process.exitCode = 1;
  }
  console.log(
    "\n| read path | auto median (range) ms | manual median (range) ms | absolute gap ms | smaller range width ms | runs x reads per grant | incorrect reads auto/manual | verdict |\n|---|---|---|---|---|---|---|---|",
  );
  const dispatchRead = (id: typeof warm.id) => async () => {
    const result = await bench.store.dispatch(bench.org, id, "NOTES", "get", ["k"]);
    return result.status === "done" && result.value === "v";
  };
  const containerRead = (id: typeof warm.id) => async () =>
    (await bench.kernel.invoke(bench.org, id, "getNote", ["k"])) === "v";
  await compareReads(
    "kernel dispatch (kv get)",
    { auto: dispatchRead(warm.id), manual: dispatchRead(manual.id) },
    5000,
  );
  await compareReads(
    "container invoke (kv get)",
    { auto: containerRead(warm.id), manual: containerRead(manual.id) },
    500,
  );
} finally {
  await sqlite.close();
  await bench.close();
}
