import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const selection = process.argv[2];
const driverNames = selection === "both" ? ["workerd", "docker"] : [selection];
if (!driverNames.every((name) => name === "workerd" || name === "docker")) {
  console.error("usage: node harness/bench.mjs <workerd|docker|both>");
  process.exit(2);
}

const ROUNDS = 3;
const COLD_SPAWNS = 20;
const WARM_CALLS = 200;
const MEMORY_APPS = { pid: 50, container: 10 };

const files = {
  "server.js": readFileSync(path.join(here, "app/server.js"), "utf8"),
  "probes.js": readFileSync(path.join(here, "app/probes.js"), "utf8"),
};
const { createKernel } = await import("../kernel/kernel.mjs");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const round1 = (value) => Math.round(value * 10) / 10;

function stats(samples) {
  const sorted = [...samples].sort((x, y) => x - y);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  return { n: sorted.length, median: at(0.5), p95: at(0.95), min: sorted[0], max: sorted.at(-1) };
}

function rssBytes(pid) {
  return Number(execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" }).trim()) * 1024;
}

function containerBytes(names) {
  const units = { B: 1, kB: 1e3, KiB: 1024, MB: 1e6, MiB: 1024 ** 2, GB: 1e9, GiB: 1024 ** 3 };
  const out = execFileSync("docker", ["stats", "--no-stream", "--format", "{{.Name}}\t{{.MemUsage}}", ...names], {
    encoding: "utf8",
  });
  return out
    .trim()
    .split("\n")
    .map((line) => {
      const used = line.split("\t")[1].split("/")[0].trim();
      const [, amount, unit] = used.match(/^([\d.]+)\s*([A-Za-z]+)$/);
      return Number(amount) * units[unit];
    });
}

async function timeCalls(call, isCorrect) {
  const samples = [];
  let errors = 0;
  for (let i = 0; i < WARM_CALLS; i++) {
    const start = performance.now();
    const value = await call();
    samples.push(performance.now() - start);
    if (!isCorrect(value)) errors += 1;
  }
  return { ...stats(samples), errors };
}

async function runRound(driverName, index) {
  const { createDriver } = await import(`../drivers/${driverName}/index.mjs`);
  const workDir = path.join(root, ".tmp", `bench-${driverName}-${index}`);
  rmSync(workDir, { recursive: true, force: true });
  mkdirSync(workDir, { recursive: true });
  const kernel = createKernel({ stateDir: path.join(workDir, "state") });
  let serial = 0;
  const spec = () => {
    const appId = `bench-${index}-${serial++}`;
    return { appId, files, entry: "server.js", grants: { NOTES: kernel.notes(appId), DB: kernel.db(appId) } };
  };
  const result = { coldErrors: 0, cold: [], phases: {} };

  const bootStart = performance.now();
  const driver = await createDriver({ kernel, workDir: path.join(workDir, "driver"), control: false });
  result.driverInfo = driver.info ?? {};
  try {
    const first = await driver.spawn(spec());
    if ((await first.invoke("ping")) !== "pong") result.coldErrors += 1;
    result.firstAppAfterBootMs = performance.now() - bootStart;
    await first.stop();

    for (let i = 0; i < COLD_SPAWNS; i++) {
      const start = performance.now();
      const app = await driver.spawn(spec());
      if ((await app.invoke("ping")) !== "pong") result.coldErrors += 1;
      result.cold.push(performance.now() - start);
      for (const [phase, ms] of Object.entries(app.timings ?? {})) (result.phases[phase] ??= []).push(ms);
      await app.stop();
    }

    const live = await driver.spawn(spec());
    await live.invoke("putNote", ["k", "v"]);
    await live.invoke("sql", ["create table t (v text)"]);
    result.warmPing = await timeCalls(() => live.invoke("ping"), (value) => value === "pong");
    result.capabilityCall = await timeCalls(() => live.invoke("getNote", ["k"]), (value) => value === "v");
    result.dbCall = await timeCalls(() => live.invoke("sql", ["select 1 as one"]), (value) => value?.[0]?.one === 1);

    const kind = live.memoryTarget.kind;
    const extra = [];
    let pingErrors = 0;
    const base = kind === "pid" ? rssBytes(live.memoryTarget.pid) : 0;
    for (let i = 0; i < MEMORY_APPS[kind]; i++) {
      const app = await driver.spawn(spec());
      if ((await app.invoke("ping")) !== "pong") pingErrors += 1;
      extra.push(app);
    }
    await sleep(2000);
    result.memory =
      kind === "pid"
        ? {
            method: `marginal host RSS per added app: (RSS with ${MEMORY_APPS.pid + 1} live apps - RSS with 1 live app) / ${MEMORY_APPS.pid}, measured after ${COLD_SPAWNS + 1} earlier apps were stopped and may still be cached`,
            hostBaseBytes: base,
            perAppBytes: (rssBytes(live.memoryTarget.pid) - base) / MEMORY_APPS.pid,
            pingErrors,
          }
        : {
            method: `median docker stats MemUsage over ${MEMORY_APPS.container} idle containers, which leaves out engine overhead outside the container cgroup`,
            perAppBytes: stats(containerBytes(extra.map((app) => app.memoryTarget.name))).median,
            pingErrors,
          };
    for (const app of extra) await app.stop();
    await live.stop();
  } finally {
    await driver.shutdown();
  }
  return result;
}

const rounds = Object.fromEntries(driverNames.map((name) => [name, []]));
for (let index = 0; index < ROUNDS; index++) {
  for (const name of driverNames) rounds[name].push(await runRound(name, index));
}

const acrossRounds = (list, pick) => {
  const values = list.map(pick);
  return { median: stats(values).median, min: Math.min(...values), max: Math.max(...values) };
};

const summary = {};
for (const name of driverNames) {
  const list = rounds[name];
  const phaseNames = [...new Set(list.flatMap((entry) => Object.keys(entry.phases)))];
  summary[name] = {
    coldStartMs: stats(list.flatMap((entry) => entry.cold)),
    coldStartMedianByRoundMs: list.map((entry) => stats(entry.cold).median),
    coldPhasesMedianMs: Object.fromEntries(
      phaseNames.map((phase) => [phase, stats(list.flatMap((entry) => entry.phases[phase] ?? [])).median]),
    ),
    firstAppAfterBootMs: acrossRounds(list, (entry) => entry.firstAppAfterBootMs),
    warmPingMs: acrossRounds(list, (entry) => entry.warmPing.median),
    capabilityCallMs: acrossRounds(list, (entry) => entry.capabilityCall.median),
    dbCallMs: acrossRounds(list, (entry) => entry.dbCall.median),
    memoryPerAppBytes: acrossRounds(list, (entry) => entry.memory.perAppBytes),
    memoryMethod: list[0].memory.method,
    driverInfo: list[0].driverInfo,
    errors: list.reduce(
      (sum, entry) =>
        sum + entry.coldErrors + entry.warmPing.errors + entry.capabilityCall.errors + entry.dbCall.errors + entry.memory.pingErrors,
      0,
    ),
  };
}

const environment = {
  when: new Date().toISOString(),
  platform: `${os.platform()} ${os.release()} ${os.arch()}`,
  cpus: os.cpus().length,
  loadAverage: os.loadavg(),
  node: process.version,
  rounds: ROUNDS,
  coldSpawnsPerRound: COLD_SPAWNS,
  warmCallsPerSeries: WARM_CALLS,
  order: "rounds alternate between drivers when both are selected",
};

mkdirSync(path.join(root, "results"), { recursive: true });
writeFileSync(
  path.join(root, "results", `bench-${selection}.json`),
  JSON.stringify({ environment, summary, rounds }, null, 2),
);

console.log(JSON.stringify(environment));
for (const name of driverNames) {
  const s = summary[name];
  const range = (r) => `${round1(r.median)} (${round1(r.min)} to ${round1(r.max)})`;
  console.log(`\n${name}`);
  console.log(`  cold start ms      median ${round1(s.coldStartMs.median)}, p95 ${round1(s.coldStartMs.p95)}, range ${round1(s.coldStartMs.min)} to ${round1(s.coldStartMs.max)}, n ${s.coldStartMs.n}`);
  console.log(`  cold phases ms     ${JSON.stringify(Object.fromEntries(Object.entries(s.coldPhasesMedianMs).map(([k, v]) => [k, round1(v)])))}`);
  console.log(`  driver start + first app ms ${range(s.firstAppAfterBootMs)}`);
  console.log(`  warm ping ms       ${range(s.warmPingMs)}`);
  console.log(`  capability call ms ${range(s.capabilityCallMs)}`);
  console.log(`  db call ms         ${range(s.dbCallMs)}`);
  console.log(`  memory per app MiB ${range({ median: s.memoryPerAppBytes.median / 2 ** 20, min: s.memoryPerAppBytes.min / 2 ** 20, max: s.memoryPerAppBytes.max / 2 ** 20 })}`);
  console.log(`  memory method      ${s.memoryMethod}`);
  console.log(`  errors             ${s.errors}`);
}
process.exit(Object.values(summary).some((s) => s.errors > 0) ? 1 : 0);
