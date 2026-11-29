// Throwaway. Answers the questions of ticket 02 by running them.
// Usage: AGOS_VARIANT=<a|b|a-gvisor|b-gvisor> node experiments.mjs
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createKernel } from "../runtime/kernel/kernel.mjs";
import { createDriver, MEMORY, variant } from "./driver.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const files = { "app.js": readFileSync(path.join(here, "app.js"), "utf8") };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const WAIT_MS = 5000;

// What happened to a call: its value, its error, or no answer within `ms`.
const outcome = (promise, ms = WAIT_MS) => {
  const start = performance.now();
  const took = () => Math.round(performance.now() - start);
  return Promise.race([
    promise.then(
      (value) => ({ answered: true, value, ms: took() }),
      (error) => ({ answered: false, error: String(error?.message ?? error).slice(0, 300), ms: took() }),
    ),
    sleep(ms).then(() => ({ answered: false, error: `no answer in ${ms} ms`, ms })),
  ]);
};

// null when the container is gone, which happens between a kill and the exit of docker run.
const memoryMiB = (name) => {
  try {
    const text = execFileSync("docker", ["stats", "--no-stream", "--format", "{{.MemUsage}}", name], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const [, value, unit] = text.match(/^([\d.]+)(\w+)/);
    return Number(value) * { KiB: 1 / 1024, MiB: 1, GiB: 1024 }[unit];
  } catch {
    return null;
  }
};

async function withDriver(label, run) {
  const workDir = path.join(here, ".tmp", `experiment-${variant}-${label}`);
  rmSync(workDir, { recursive: true, force: true });
  mkdirSync(workDir, { recursive: true });
  const kernel = createKernel({ stateDir: path.join(workDir, "state") });
  let serial = 0;
  const logTail = () => readFileSync(path.join(workDir, "driver/boundary.log"), "utf8").trim().split("\n").slice(-3).join(" | ").slice(0, 600);
  let driver;
  try {
    driver = await createDriver({ kernel, workDir: path.join(workDir, "driver"), control: false });
  } catch (error) {
    return { started: false, error: String(error.message), log: logTail() };
  }
  const app = (limits) => driver.spawn({ appId: `${label}-${serial++}`, files, entry: "app.js", grants: {}, limits });
  try {
    return { started: true, ...(await run({ driver, app, logTail })) };
  } finally {
    await driver.shutdown();
  }
}

const experiments = {
  async ping() {
    return withDriver("ping", async ({ app }) => ({ ping: await outcome(app().then((one) => one.invoke("ping"))) }));
  },
  // One worker that never yields. Does another worker in the same workerd still answer?
  async busyLoop() {
    return withDriver("busy", async ({ app, driver }) => {
      const [busy, other] = [await app(), await app()];
      const before = await outcome(other.invoke("ping"));
      const spin = outcome(busy.invoke("spinForever"), 3 * WAIT_MS);
      await sleep(500);
      const during = await outcome(other.invoke("ping"));
      const fresh = await outcome(app().then((third) => third.invoke("ping")));
      return { otherBefore: before, otherDuringLoop: during, newAppDuringLoop: fresh, loop: await spin, workerdAlive: driver.alive() };
    });
  },
  // One worker that allocates until something stops it. What stops it, and who else dies?
  async memoryGrowth() {
    return withDriver("memory", async ({ app, driver, logTail }) => {
      const [greedy, other] = [await app(), await app()];
      await other.invoke("setMark", ["kept"]);
      const steps = [];
      for (let total = 0; total < 4096; total += 128) {
        const step = await outcome(greedy.invoke("grow", [128]), 20_000);
        steps.push({ askedMiB: total + 128, answered: step.answered, error: step.error, containerMiB: memoryMiB(driver.container) });
        if (!step.answered) break;
      }
      await sleep(1000);
      return {
        containerLimit: MEMORY,
        lastSteps: steps.slice(-3),
        workerdAlive: driver.alive(),
        // SIGKILL, or 137 from docker run, under a container memory limit is the kernel's out-of-memory killer.
        exit: driver.exit(),
        otherAfter: await outcome(other.invoke("getMark")),
        greedyAfter: await outcome(greedy.invoke("ping")),
        log: logTail(),
      };
    });
  },
  // Worker Loader takes `limits` on the Cloudflare platform. Does this workerd enforce them?
  async workerLimits() {
    return withDriver("limits", async ({ app }) => {
      const limited = await app({ cpuMs: 50 });
      return {
        asked: { cpuMs: 50 },
        spin2000ms: await outcome(limited.invoke("spin", [2000])),
        note: "enforced if spin fails near 50 ms. The API has no memory limit to ask for.",
      };
    });
  },
  // Can the supervisor stop one dynamic worker and leave the others?
  async stopOne() {
    return withDriver("stop", async ({ app, driver }) => {
      const target = await app();
      await target.invoke("setMark", ["before"]);
      const offers = await driver.introspect(target.processId);
      // The only handle the driver has is to forget the worker. The isolate stays loaded.
      await target.stop();
      const sameId = await driver.introspect(target.processId).then((v) => ({ answered: true, v }), (e) => ({ answered: false, error: String(e) }));
      return { loaderOffers: offers.loader, stubOffers: offers.stub, afterStopLoaderStillServesId: sameId.answered };
    });
  },
  // 500 loaded apps in one workerd.
  async manyApps() {
    return withDriver("many", async ({ app, driver }) => {
      const COUNT = 500;
      const idle = memoryMiB(driver.container);
      const apps = [];
      const start = performance.now();
      let loadErrors = 0;
      let firstError;
      for (let i = 0; i < COUNT; i++) {
        try {
          const one = await app();
          await one.invoke("setMark", [i]);
          apps.push([i, one]);
        } catch (error) {
          loadErrors += 1;
          firstError ??= `app ${i}: ${String(error.message).slice(0, 200)}`;
        }
      }
      const loadMs = performance.now() - start;
      await sleep(2000);
      const loaded = memoryMiB(driver.container);
      let answered = 0;
      let keptState = 0;
      const pingStart = performance.now();
      for (const [i, one] of apps) {
        const got = await outcome(one.invoke("getMark"));
        if (got.answered) answered += 1;
        if (got.value === i) keptState += 1;
      }
      return {
        count: COUNT, loadErrors, firstError, answered, keptState,
        loadAllMs: Math.round(loadMs), pingAllMs: Math.round(performance.now() - pingStart),
        idleMiB: idle, loadedMiB: loaded, perAppMiB: loaded === null ? null : (loaded - idle) / COUNT,
        workerdAlive: driver.alive(), exit: driver.exit(), containerLimit: MEMORY,
      };
    });
  },
};

// Runs one experiment in a child process, because the driver reads its switches from the environment once.
function withEnv(name, env) {
  const text = execFileSync(process.execPath, [fileURLToPath(import.meta.url), name], {
    env: { ...process.env, ...env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return JSON.parse(text)[name];
}

const only = process.argv[2];
const results = { variant, when: new Date().toISOString(), platform: `${os.platform()} ${os.release()} ${os.arch()}` };
for (const [name, run] of Object.entries(experiments)) {
  if (only && only !== name) continue;
  results[name] = await run();
  console.error(`done ${name}`);
}
if (!only) {
  // Without --experimental, does workerd accept the Worker Loader binding?
  results.noExperimentalFlag = withEnv("ping", { AGOS_NO_EXPERIMENTAL: "1" });
  // 500 apps do not fit in the 1 GiB of the default boundary. Do they fit in 4 GiB?
  results.manyAppsWith4g = withEnv("manyApps", { AGOS_MEMORY: "4g" });
  mkdirSync(path.join(here, "results"), { recursive: true });
  writeFileSync(path.join(here, "results", `experiments-${variant}.json`), JSON.stringify(results, null, 2));
}
console.log(JSON.stringify(results, null, 2));
process.exit(0);
