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

const makeDriver = (options: { sandbox: boolean; workDir: string }) => createContainerDriver({ runtime, ...options });
const bench = session(makeDriver, true);
const sqlite = sqliteSession(makeDriver);
try {
  const { app } = bench.app("Banco");
  const warm = await bench.kernel.startApp(bench.org, app.id);
  await bench.kernel.invoke(bench.org, warm.id, "putNote", ["k", "v"]);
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
} finally {
  await sqlite.close();
  await bench.close();
}
