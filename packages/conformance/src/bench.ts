import { performance } from "node:perf_hooks";
import { createContainerDriver } from "../../driver-container/src/driver.ts";
import { localOwnerConfig } from "../../protocol/src/index.ts";
import { session } from "./fixture.ts";

// Budgets from .scratch/kernel-spine/spec.md.
const BUDGETS = { dispatch: 1, call: 5, coldStart: 1000 };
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

const bench = session(({ sandbox, workDir }) => createContainerDriver({ runtime, workDir, sandbox }), true);
try {
  const { app } = bench.app("Banco");
  const warm = await bench.kernel.startApp(bench.org, app.id);
  await bench.kernel.invoke(bench.org, warm.id, "putNote", ["k", "v"]);
  const results = {
    dispatch: await time(5000, 500, () => bench.store.dispatch(bench.org, warm.id, "NOTES", "get", ["k"])),
    call: await time(500, 50, () => bench.kernel.invoke(bench.org, warm.id, "getNote", ["k"])),
    coldStart: await time(10, 1, async () => {
      const cold = await bench.kernel.startApp(bench.org, app.id);
      await bench.kernel.invoke(bench.org, cold.id, "ping", []);
      await bench.kernel.stopProcess(bench.org, cold.id);
    }),
  };
  const labels = {
    dispatch: "kernel dispatch (kv get, in process)",
    call: "container app invoke with one kv call",
    coldStart: "container cold start to first ping",
  };
  console.log(`runtime ${runtime}, node ${process.version}`);
  console.log(
    "| metric | median ms | p95 ms | min..max ms | runs | budget ms | verdict |\n|---|---|---|---|---|---|---|",
  );
  for (const key of Object.keys(results) as (keyof typeof results)[]) {
    const r = results[key];
    const verdict = r.median < BUDGETS[key] ? "within" : "OVER";
    console.log(
      `| ${labels[key]} | ${r.median.toFixed(3)} | ${r.p95.toFixed(3)} | ${r.min.toFixed(3)}..${r.max.toFixed(3)} | ${r.runs} | < ${BUDGETS[key]} | ${verdict} |`,
    );
    if (verdict === "OVER") process.exitCode = 1;
  }
} finally {
  await bench.close();
}
