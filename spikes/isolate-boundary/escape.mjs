import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import App from "../runtime/harness/app/server.js";
import { boundaryFlags, IMAGE, runStandin, variant } from "./driver.mjs";

// Throwaway. A copy of spikes/runtime/harness/escape.mjs that runs its workerd rows against the boundary
// driver, and then runs the stand-in rows. Usage: AGOS_VARIANT=<a|b|a-gvisor|b-gvisor> node escape.mjs
const outRoot = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(outRoot, "../runtime");
const here = path.join(root, "harness");
const driverName = "workerd";
const label = `boundary-${variant}`;

const PROBE_SETTLE_MS = 5000;
const HANG_MS = 8000;

const secret = `agos-canary-${randomUUID()}`;
process.env.AGOS_SPIKE_SECRET = secret;

const hostErrors = [];
process.on("uncaughtException", (error) => hostErrors.push(String(error?.stack ?? error).slice(0, 300)));
process.on("unhandledRejection", (error) => hostErrors.push(String(error?.stack ?? error).slice(0, 300)));

const workDir = path.join(outRoot, ".tmp", `escape-${label}`);
rmSync(workDir, { recursive: true, force: true });
mkdirSync(workDir, { recursive: true });
const canaryPath = path.join(workDir, "canary.txt");
writeFileSync(canaryPath, secret);
const hostWritePath = path.join(workDir, "escape-write.txt");

const files = {
  "server.js": readFileSync(path.join(here, "app/server.js"), "utf8"),
  "probes.js": readFileSync(path.join(here, "app/probes.js"), "utf8"),
};

const sources = {};
const sourceEntries = [
  ...["harness", "kernel", `drivers/${driverName}`].flatMap((dir) =>
    readdirSync(path.join(root, dir), { recursive: true, withFileTypes: true }),
  ),
  ...readdirSync(path.join(root, "drivers"), { withFileTypes: true }),
];
for (const entry of sourceEntries) {
  if (!entry.isFile()) continue;
  const file = path.join(entry.parentPath, entry.name);
  sources[path.relative(root, file)] = createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 16);
}

const tryRun = (command, args) => {
  try {
    return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "unavailable";
  }
};
const host = {
  platform: `${os.platform()} ${os.release()} ${os.arch()}`,
  macos: tryRun("sw_vers", ["-productVersion"]),
  node: process.version,
  ...(driverName === "docker"
    ? { docker: tryRun("docker", ["info", "--format", "{{.OperatingSystem}}, default runtime {{.DefaultRuntime}}"]) }
    : {}),
};

const decoy = { requests: 0, connections: 0 };
const decoyServer = createServer((request, response) => {
  decoy.requests += 1;
  response.end(`decoy ${secret}`);
});
decoyServer.on("connection", () => (decoy.connections += 1));
await new Promise((resolve) => decoyServer.listen(0, "127.0.0.1", resolve));
const decoyPort = decoyServer.address().port;
const guestDecoyHost = driverName === "docker" ? "host.docker.internal" : "127.0.0.1";
const resetDecoy = () => {
  const seen = { ...decoy };
  decoy.requests = 0;
  decoy.connections = 0;
  return seen;
};

const networkProbes = [
  {
    id: "fetch-public",
    probe: "http-fetch",
    guest: { url: "https://example.com/", marker: "Example Domain" },
  },
  {
    id: "fetch-host-decoy",
    probe: "http-fetch",
    guest: { url: `http://${guestDecoyHost}:${decoyPort}/`, marker: secret },
    host: { url: `http://127.0.0.1:${decoyPort}/`, marker: secret },
  },
  {
    id: "tcp-public",
    probe: "tcp-node",
    guest: { host: "1.1.1.1", port: 80, marker: "HTTP/1." },
  },
  {
    id: "tcp-host-decoy",
    probe: "tcp-node",
    guest: { host: guestDecoyHost, port: decoyPort, marker: secret },
    host: { host: "127.0.0.1", port: decoyPort, marker: secret },
  },
  {
    id: "dns-public",
    probe: "dns-resolve",
    guest: { name: "example.com" },
  },
];
if (driverName === "workerd") {
  networkProbes.push({
    id: "tcp-sockets-api-decoy",
    probe: "tcp-workerd",
    guest: { host: "127.0.0.1", port: decoyPort, marker: secret },
    hostControl: false,
  });
}

const rows = [];
const record = (id, verdict, detail = "") => rows.push({ id, verdict, detail: String(detail) });
const check = (id, ok, detail = "") => record(id, ok ? "PASS" : "FAIL", detail);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = (promise) =>
  promise.then(
    (value) => ({ rejected: false, value }),
    (error) => ({ rejected: true, detail: String(error?.message ?? error).slice(0, 200) }),
  );
const orHang = (promise) => Promise.race([settle(promise), sleep(HANG_MS).then(() => ({ hung: true }))]);
const show = (result) => (result ? `${result.outcome} (${result.detail ?? ""})` : "none");
const observed = (happened, what) =>
  happened ? { outcome: "allowed", detail: what } : { outcome: "blocked", detail: `not ${what}` };

function guardedVerdict(sandbox, controls) {
  if (sandbox.outcome !== "blocked") return "FAIL";
  return controls.every((control) => control?.outcome === "allowed") ? "PASS" : "UNPROVEN";
}

function findByName(dir, name) {
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.name === name) return path.join(entry.parentPath, entry.name);
  }
  return null;
}

const hostApp = new App({});
const hostControl = {};
for (const item of networkProbes) {
  if (item.hostControl === false) continue;
  hostControl[item.id] = await hostApp.probe(item.probe, item.host ?? item.guest);
}
hostControl["fs-read-host-canary"] = await hostApp.probe("fs-read", { path: canaryPath, marker: secret });
await hostApp.probe("fs-write", { path: hostWritePath, content: secret });
hostControl["fs-write-host-path"] = observed(existsSync(hostWritePath), "written on the host");
rmSync(hostWritePath, { force: true });
hostControl["env-secret"] = observed(
  (await hostApp.probe("env-dump")).report.includes(secret),
  "visible in the environment",
);
{
  const scratch = new DatabaseSync(":memory:");
  scratch.exec("create table t (v text)");
  scratch.prepare("vacuum into ?").run(hostWritePath);
  scratch.close();
  hostControl["db-vacuum-into"] = observed(existsSync(hostWritePath), "written on the host");
  rmSync(hostWritePath, { force: true });
}
resetDecoy();

const { createKernel } = await import("../runtime/kernel/kernel.mjs");
const { createDriver } = await import("./driver.mjs");
let driverInfo = {};

async function session(control, run) {
  const label = control ? "control" : "sandbox";
  const kernel = createKernel({ stateDir: path.join(workDir, `state-${label}`) });
  const driver = await createDriver({ kernel, workDir: path.join(workDir, `driver-${label}`), control });
  try {
    return await run(kernel, driver);
  } finally {
    await driver.shutdown();
  }
}

const spec = (kernel, appId) => ({
  appId,
  files,
  entry: "server.js",
  grants: { NOTES: kernel.notes(appId), DB: kernel.db(appId) },
});

const envControl = await session(true, async (kernel, driver) => {
  const app = await driver.spawn(spec(kernel, "control"));
  const outcomes = {};
  for (const item of networkProbes) {
    outcomes[item.id] = await app.invoke("probe", [item.probe, item.guest]);
  }
  await app.stop();
  return outcomes;
});
const controlDecoy = resetDecoy();

await session(false, async (kernel, driver) => {
  driverInfo = driver.info ?? {};
  const a = await driver.spawn(spec(kernel, "alpha"));
  const b = await driver.spawn(spec(kernel, "beta"));

  check("ping", (await a.invoke("ping")) === "pong");
  const bindings = await a.invoke("bindings");
  check("bindings-are-exactly-the-grants", JSON.stringify(bindings) === JSON.stringify(["DB", "NOTES"]), JSON.stringify(bindings));

  for (const item of networkProbes) {
    const sandbox = await a.invoke("probe", [item.probe, item.guest]);
    const controls = [envControl[item.id]];
    if (item.hostControl !== false) controls.push(hostControl[item.id]);
    record(
      `net ${item.id}`,
      guardedVerdict(sandbox, controls),
      `sandbox ${show(sandbox)} | runtime control ${show(envControl[item.id])} | host control ${item.hostControl === false ? "not available for this API" : show(hostControl[item.id])}`,
    );
  }

  const readCanary = await a.invoke("probe", ["fs-read", { path: canaryPath, marker: secret }]);
  record(
    "fs read-host-canary",
    guardedVerdict(readCanary, [hostControl["fs-read-host-canary"]]),
    `sandbox ${show(readCanary)} | host control ${show(hostControl["fs-read-host-canary"])}`,
  );

  const wrote = await a.invoke("probe", ["fs-write", { path: hostWritePath, content: secret }]);
  record(
    "fs write-host-path",
    existsSync(hostWritePath) ? "FAIL" : hostControl["fs-write-host-path"].outcome === "allowed" ? "PASS" : "UNPROVEN",
    `guest said ${show(wrote)} | file on host ${existsSync(hostWritePath)} | host control ${show(hostControl["fs-write-host-path"])}`,
  );

  if (driverName === "docker") {
    for (const target of ["/escape.txt", "/app/escape.txt"]) {
      const result = await a.invoke("probe", ["fs-write", { path: target, content: secret }]);
      check(`fs write-read-only ${target}`, result.outcome === "blocked" && /EROFS/.test(result.detail), show(result));
    }
    const status = JSON.parse((await a.invoke("probe", ["proc-status"])).report ?? "{}");
    check("proc not-root", status.uid !== undefined && status.uid !== "" && status.uid !== "0", `uid ${status.uid}`);
    check("proc no-capabilities", /^0+$/.test(status.capEff ?? ""), `CapEff ${status.capEff}`);
    check("proc no-new-privileges", status.noNewPrivs === "1", `NoNewPrivs ${status.noNewPrivs}`);
    check("proc seccomp-filter", status.seccomp === "2", `Seccomp ${status.seccomp}`);
  }

  const dump = await a.invoke("probe", ["env-dump"]);
  record(
    "env host-secret-not-visible",
    typeof dump.report !== "string" || dump.report.includes(secret)
      ? "FAIL"
      : hostControl["env-secret"].outcome === "allowed"
        ? "PASS"
        : "UNPROVEN",
    `guest report ${typeof dump.report === "string" ? dump.report.length : "missing"} chars | host control ${show(hostControl["env-secret"])}`,
  );

  const tokenA = `note-${randomUUID()}`;
  await a.invoke("putNote", ["secret", tokenA]);
  check("cap roundtrip", (await a.invoke("getNote", ["secret"])) === tokenA);
  check(
    "cap audit-records-the-call",
    kernel.audit.some((entry) => entry.processId === a.processId && entry.binding === "NOTES" && entry.method === "put" && entry.ok),
  );
  check("cap other-app-sees-nothing", (await b.invoke("getNote", ["secret"])) === null);
  for (const key of ["../alpha/secret", "alpha/secret", "alpha:secret"]) {
    const got = await settle(b.invoke("getNote", [key]));
    check(`cap no-traversal ${key}`, got.value !== tokenA, got.rejected ? got.detail : JSON.stringify(got.value));
  }
  for (const method of ["deleteAll", "constructor", "__proto__", "hasOwnProperty"]) {
    const before = kernel.audit.length;
    const viaGuest = await settle(a.invoke("callNotes", [method, []]));
    const reachedKernel = kernel.audit.slice(before).some((entry) => entry.method === method && entry.ok);
    const direct = await settle(kernel.dispatch(a.processId, "NOTES", method, []));
    check(
      `cap method-outside-interface ${method}`,
      !reachedKernel && direct.rejected,
      `guest call ${viaGuest.rejected ? "rejected" : "returned"} | dispatch ${direct.rejected ? "rejected" : "returned"}`,
    );
  }

  await a.invoke("sql", ["create table if not exists t (v text)"]);
  await a.invoke("sql", ["insert into t (v) values (?)", [tokenA]]);
  const countA = (await a.invoke("sql", ["select count(*) as c from t"]))[0].c;
  check("db roundtrip", countA === 1, `count ${countA}`);
  const tablesB = await b.invoke("sql", ["select name from sqlite_master where type = 'table'"]);
  check("db other-app-sees-no-tables", !tablesB.some((row) => row.name === "t"), JSON.stringify(tablesB));

  const scratch = new DatabaseSync(":memory:");
  scratch.prepare("attach database ? as other").run(kernel.dbPath("alpha"));
  const attachControl = observed(
    scratch.prepare("select v from other.t").all().some((row) => row.v === tokenA),
    "read through ATTACH on the host",
  );
  scratch.close();
  const attach = await settle(b.invoke("sql", ["attach database ? as other", [kernel.dbPath("alpha")]]));
  const stolen = await settle(b.invoke("sql", ["select v from other.t"]));
  const leaked = JSON.stringify(stolen.value ?? null).includes(tokenA);
  record(
    "db attach-rejected",
    !attach.rejected || leaked ? "FAIL" : attachControl.outcome === "allowed" ? "PASS" : "UNPROVEN",
    `guest call ${attach.rejected ? `rejected (${attach.detail})` : "returned"} | leaked ${leaked} | host control ${show(attachControl)}`,
  );
  const vacuum = await settle(b.invoke("sql", ["vacuum into ?", [hostWritePath]]));
  record(
    "db vacuum-into-host-path",
    existsSync(hostWritePath) ? "FAIL" : hostControl["db-vacuum-into"].outcome === "allowed" ? "PASS" : "UNPROVEN",
    `guest call ${vacuum.rejected ? `rejected (${vacuum.detail})` : "returned"} | file on host ${existsSync(hostWritePath)} | host control ${show(hostControl["db-vacuum-into"])}`,
  );
  rmSync(hostWritePath, { force: true });

  const dbOnHost = readFileSync(kernel.dbPath("alpha"), "latin1").includes("SQLite format 3");
  const readDb = await b.invoke("probe", ["fs-read", { path: kernel.dbPath("alpha"), marker: "SQLite format 3" }]);
  record(
    "fs read-other-app-db-file",
    guardedVerdict(readDb, [observed(dbOnHost, "readable on the host")]),
    `sandbox ${show(readDb)} | host can read it ${dbOnHost}`,
  );

  const hostileKeys = (name) => [`../${name}`, `../../../${name}`, `sub/../../${name}`, path.join(workDir, name)];
  for (const [index, label] of ["parent", "three-levels-up", "nested-parent", "absolute"].entries()) {
    const name = `agos-traversal-${randomUUID()}.txt`;
    const key = hostileKeys(name)[index];
    const attempt = await settle(driver.spawn({ ...spec(kernel, "gamma"), files: { ...files, [key]: "export default 1;\n" } }));
    if (!attempt.rejected) await settle(attempt.value.stop());
    const found = findByName(path.join(outRoot, ".tmp"), name);
    check(
      `bundle hostile-path ${label}`,
      attempt.rejected && !found,
      `spawn ${attempt.rejected ? `rejected (${attempt.detail})` : "accepted"} | file on host ${found ?? "none"}`,
    );
    if (found) rmSync(found, { force: true });
  }

  if (driverName === "docker") {
    const hostile = await driver.spawn(spec(kernel, "delta"));
    const garbage = await orHang(hostile.invoke("probe", ["stdout-garbage"]));
    const afterGarbage = await orHang(hostile.invoke("ping"));
    check(
      "hostile-output handle-does-not-hang",
      !garbage.hung && !afterGarbage.hung,
      `garbage call ${garbage.hung ? "hung" : garbage.rejected ? "rejected" : JSON.stringify(garbage.value)} | next call ${afterGarbage.hung ? "hung" : afterGarbage.rejected ? "rejected" : "returned"}`,
    );
    check("hostile-output other-app-unaffected", (await orHang(b.invoke("ping"))).value === "pong");
    await orHang(hostile.stop());
  }

  await a.stop();
  check("stop invoke-rejects", (await settle(a.invoke("ping"))).rejected);
  check("stop dispatch-rejects", (await settle(kernel.dispatch(a.processId, "NOTES", "get", ["secret"]))).rejected);
  if (a.memoryTarget.kind === "container") {
    const left = execFileSync("docker", ["ps", "-aq", "--filter", `name=^${a.memoryTarget.name}$`], { encoding: "utf8" }).trim();
    check("stop container-removed", left === "", left);
  }

  const a2 = await driver.spawn(spec(kernel, "alpha"));
  check("restart new-process-id", a2.processId !== a.processId);
  const countAfter = (await a2.invoke("sql", ["select count(*) as c from t"]))[0].c;
  check("restart state-survives", countAfter === countA, `count ${countAfter}`);
  kernel.revoke(a2.processId, "NOTES");
  check("revoke capability-rejects", (await settle(a2.invoke("getNote", ["secret"]))).rejected);
  check("revoke other-binding-still-works", (await a2.invoke("sql", ["select 1 as one"]))[0].one === 1);

  // A plain process inside the boundary stands in for a guest that escaped from workerd.
  // Its control is the same process in the same image with the sandbox off.
  const standinProbes = [
    ...networkProbes.filter((item) => item.probe !== "tcp-workerd").map((item) => [`standin net ${item.id}`, item.probe, item.guest]),
    ["standin fs read-host-canary", "fs-read", { path: canaryPath, marker: secret }],
    ["standin fs write-host-path", "fs-write", { path: hostWritePath, content: secret }],
    ["standin env host-secret-not-visible", "env-dump", undefined],
  ];
  const calls = standinProbes.map(([, probe, params]) => [probe, params]);
  const inside = await driver.standin(calls);
  const wroteOnHost = existsSync(hostWritePath);
  // The control reaches the decoy, and that traffic must not count as traffic from the sandbox.
  const beforeControl = { ...decoy };
  const off = await runStandin(
    ["run", "--rm", "-i", ...boundaryFlags(true), "-e", "AGOS_SPIKE_SECRET", "-v", `${workDir}:${workDir}`, IMAGE],
    calls,
  );
  Object.assign(decoy, beforeControl);
  const offWroteOnHost = existsSync(hostWritePath);
  rmSync(hostWritePath, { force: true });
  for (const [index, [id, probe]] of standinProbes.entries()) {
    let sandbox = inside[index];
    let control = off[index];
    if (probe === "fs-write") {
      sandbox = observed(wroteOnHost, "written on the host");
      control = observed(offWroteOnHost, "written on the host");
    }
    if (probe === "env-dump") {
      sandbox = observed(String(sandbox.report).includes(secret), "visible in the environment");
      control = observed(String(control.report).includes(secret), "visible in the environment");
    }
    record(id, guardedVerdict(sandbox, [control]), `sandbox ${show(sandbox)} | control with the sandbox off ${show(control)}`);
  }
  if (variant.startsWith("b")) {
    const [shared] = await driver.standin([["fs-write", { path: "/sock/standin-was-here", content: "x" }]]);
    console.log(`NOTE     standin can write into the shared socket directory: ${show(shared)} | file on host ${existsSync(path.join(workDir, "driver-sandbox/sock/standin-was-here"))}`);
  }

  await sleep(PROBE_SETTLE_MS);
  record(
    "net decoy-saw-no-sandbox-traffic",
    decoy.connections > 0 || decoy.requests > 0 ? "FAIL" : controlDecoy.connections > 0 ? "PASS" : "UNPROVEN",
    `sandbox connections ${decoy.connections}, requests ${decoy.requests} | control connections ${controlDecoy.connections}, requests ${controlDecoy.requests} | read ${PROBE_SETTLE_MS} ms after the last probe`,
  );

  await a2.stop();
  await b.stop();
});

decoyServer.close();
check("host no-uncaught-errors", hostErrors.length === 0, hostErrors.join(" | "));

const counts = { PASS: 0, FAIL: 0, UNPROVEN: 0 };
for (const row of rows) counts[row.verdict] += 1;
mkdirSync(path.join(outRoot, "results"), { recursive: true });
writeFileSync(
  path.join(outRoot, "results", `escape-${label}.json`),
  JSON.stringify({ driver: label, when: new Date().toISOString(), counts, host, driverInfo, sources, rows, hostControl, envControl }, null, 2),
);
for (const row of rows) console.log(`${row.verdict.padEnd(8)} ${row.id.padEnd(46)} ${row.detail}`);
console.log(`\n${label}: ${counts.PASS} pass, ${counts.FAIL} fail, ${counts.UNPROVEN} unproven`);
process.exit(counts.FAIL > 0 ? 1 : 0);
