// Throwaway. What the boundary costs: start, a new app in a warm workerd, a warm call, and memory.
// Usage: AGOS_VARIANT=<a|b|a-gvisor|b-gvisor> node bench.mjs
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createKernel } from "../runtime/kernel/kernel.mjs";
import { createDriver, MEMORY, variant } from "./driver.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const files = { "app.js": readFileSync(path.join(here, "app.js"), "utf8") };
const ROUNDS = 5;
const COLD_APPS = 20;
const WARM_CALLS = 200;
const MEMORY_APPS = 50;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const memoryMiB = (name) => {
  const text = execFileSync("docker", ["stats", "--no-stream", "--format", "{{.MemUsage}}", name], { encoding: "utf8" });
  const [, value, unit] = text.match(/^([\d.]+)(\w+)/);
  return Number(value) * { KiB: 1 / 1024, MiB: 1, GiB: 1024 }[unit];
};
const summary = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const round = (value) => Math.round(value * 100) / 100;
  return { median: round(sorted[Math.floor(sorted.length / 2)]), min: round(sorted[0]), max: round(sorted.at(-1)), n: sorted.length };
};

async function round(index) {
  const workDir = path.join(here, ".tmp", `bench-${variant}-${index}`);
  rmSync(workDir, { recursive: true, force: true });
  mkdirSync(workDir, { recursive: true });
  const kernel = createKernel({ stateDir: path.join(workDir, "state") });
  let serial = 0;
  let errors = 0;
  const expect = (ok) => (errors += ok ? 0 : 1);

  const start = performance.now();
  const driver = await createDriver({ kernel, workDir: path.join(workDir, "driver"), control: false });
  const spawn = () => {
    const appId = `bench-${index}-${serial++}`;
    return driver.spawn({ appId, files, entry: "app.js", grants: { NOTES: kernel.notes(appId) } });
  };
  try {
    const bootMs = performance.now() - start;
    const idleMiB = memoryMiB(driver.container);
    const firstStart = performance.now();
    const first = await spawn();
    expect((await first.invoke("ping")) === "pong");
    const firstAppMs = performance.now() - firstStart;

    const coldMs = [];
    for (let i = 0; i < COLD_APPS; i++) {
      const before = performance.now();
      const app = await spawn();
      expect((await app.invoke("ping")) === "pong");
      coldMs.push(performance.now() - before);
      await app.stop();
    }

    const warmMs = [];
    for (let i = 0; i < WARM_CALLS; i++) {
      const before = performance.now();
      expect((await first.invoke("ping")) === "pong");
      warmMs.push(performance.now() - before);
    }

    await sleep(2000);
    const base = memoryMiB(driver.container);
    for (let i = 0; i < MEMORY_APPS; i++) expect((await (await spawn()).invoke("ping")) === "pong");
    await sleep(2000);
    const perAppMiB = (memoryMiB(driver.container) - base) / MEMORY_APPS;
    return { bootMs, firstAppMs, coldMs, warmMs, idleMiB, perAppMiB, errors };
  } finally {
    await driver.shutdown();
  }
}

const rounds = [];
for (let index = 0; index < ROUNDS; index++) rounds.push(await round(index));

const result = {
  variant,
  environment: {
    when: new Date().toISOString(),
    platform: `${os.platform()} ${os.release()} ${os.arch()}`,
    cpus: os.cpus().length,
    loadAverage: os.loadavg(),
    node: process.version,
    containerLimits: { memory: MEMORY, cpus: 1 },
  },
  method: {
    startMs: `docker run until the supervisor answers, plus the first app until it answers a ping. One per round, ${ROUNDS} rounds, each with a new container. The image is already local.`,
    newAppInWarmWorkerdMs: `spawn until the first ping answers, in a workerd that already runs. ${COLD_APPS} per round.`,
    warmCallMs: `one ping to a loaded app, from the host and back. Median of ${WARM_CALLS} per round, then across rounds.`,
    idleWorkerdMiB: "docker stats MemUsage of the container after the supervisor answers and before any app. In variant A this includes the node relay.",
    perAppMiB: `(MemUsage with ${MEMORY_APPS + COLD_APPS + 1} loaded apps - MemUsage with ${COLD_APPS + 1}) / ${MEMORY_APPS}. Stopped apps stay loaded, because the loader has no unload.`,
  },
  startMs: summary(rounds.map((r) => r.bootMs + r.firstAppMs)),
  bootMs: summary(rounds.map((r) => r.bootMs)),
  firstAppMs: summary(rounds.map((r) => r.firstAppMs)),
  newAppInWarmWorkerdMs: summary(rounds.flatMap((r) => r.coldMs)),
  warmCallMs: summary(rounds.map((r) => summary(r.warmMs).median)),
  idleWorkerdMiB: summary(rounds.map((r) => r.idleMiB)),
  perAppMiB: summary(rounds.map((r) => r.perAppMiB)),
  errors: rounds.reduce((sum, r) => sum + r.errors, 0),
  rounds,
};
mkdirSync(path.join(here, "results"), { recursive: true });
writeFileSync(path.join(here, "results", `bench-${variant}.json`), JSON.stringify(result, null, 2));
const { rounds: _rounds, method: _method, ...print } = result;
console.log(JSON.stringify(print, null, 1));
process.exit(result.errors > 0 ? 1 : 0);
