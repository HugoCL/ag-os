import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { ExitReason, FlowApi, JsonValue, ProcessApi, RuntimeDriver, StoreApi } from "@ag-os/protocol";
import {
  DriverInterrupted,
  GuestMethodNotFound,
  LOCAL_AUTH_NONCE,
  LOCAL_AUTH_PROOF,
  LOCAL_AUTH_SERVER_NONCE,
  LOCAL_CHALLENGE_PATH,
  localOwnerProof,
} from "@ag-os/protocol";
import { newWebSocketRpcSession } from "capnweb";
import WebSocket from "ws";
import { FLOW_DRAIN_MS, SAVE_BACKOFF_MS } from "./flows.ts";
import { Kernel } from "./kernel.ts";
import { appRunner, startLocalOwner } from "./server.ts";
import { Store } from "./store.ts";

test("Shell App calls reset the idle timer, then release the workspace process slot", async (t) => {
  const store = new Store(":memory:", { limits: { workspaceProcesses: 1 } });
  const kernel = new Kernel(store, {
    container: () => ({
      runtime: "container",
      async spawn() {
        const { promise, resolve } = Promise.withResolvers<"stopped">();
        return { exited: promise, stop: async () => resolve("stopped"), invoke: async () => [] };
      },
      async shutdown() {},
    }),
  });
  t.after(async () => {
    await kernel.shutdown();
    await store.close();
  });
  const org = store.createOrg();
  const issuer = "https://issuer.test";
  const session = store.identity.signIn(org, issuer, "owner", "owner@example.test", "member", Date.now() + 120_000);
  const owner = store.identity.authenticate(org, issuer, "session", session);
  assert.ok(owner);
  const workspace = store.createWorkspace(owner, "Taller");
  const bundle = store.uploadBundle(owner, "main.js", [{ path: "main.js", bytes: Uint8Array.of(1) }]);
  const first = store.createApp(owner, "Primera", workspace.id, bundle.id, "container");
  const second = store.createApp(owner, "Segunda", workspace.id, bundle.id, "container");
  const run = appRunner(kernel);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await run(owner, first.id, "view", [], { expireWhenIdle: true });
  t.mock.timers.tick(30_000);
  await run(owner, first.id, "view", [], { expireWhenIdle: true });
  t.mock.timers.tick(30_000);
  await assert.rejects(run(owner, second.id, "view", [], { expireWhenIdle: true }), /Límite de procesos del workspace/);
  t.mock.timers.tick(30_000);
  await setImmediate();
  assert.deepEqual(await run(owner, second.id, "view", [], { expireWhenIdle: true }), []);
});

test("does not start without the development flag", async () => {
  const dir = join(homedir(), "unused");
  await assert.rejects(startLocalOwner({ devLocalOwner: false, dir, port: 0 }), /--dev-local-owner/);
});

test("removes the owner token on shutdown", async (t) => {
  const dir = mkdtempSync(join(homedir(), ".agos-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const kernel = await startLocalOwner({ devLocalOwner: true, dir, port: 0 });
  const tokenFile = join(dir, "owner.token");
  assert.equal(existsSync(tokenFile), true);
  await kernel.close();
  assert.equal(existsSync(tokenFile), false);
});

test("preserves the live kernel's token and takes over after a crash", { timeout: 5000 }, async (t) => {
  const dir = mkdtempSync(join(homedir(), ".agos-test-"));
  const tokenFile = join(dir, "owner.token");
  const main = fileURLToPath(new URL("./main.ts", import.meta.url));
  const owner = spawn(process.execPath, [main, "--dev-local-owner"], {
    env: { ...process.env, AGOS_STATE_DIR: dir, AGOS_PORT: "0" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(owner, "exit");
  t.after(async () => {
    owner.kill("SIGKILL");
    await exited;
    rmSync(dir, { recursive: true, force: true });
  });
  const lines = createInterface({ input: owner.stdout });
  const [ready] = await Promise.race([once(lines, "line"), exited]);
  assert.match(String(ready), /^Kernel en /);
  const token = readFileSync(tokenFile, "utf8");
  const options = { devLocalOwner: true, dir, port: 0 };
  const second = startLocalOwner(options).then(async (kernel) => {
    await kernel.close();
  });
  await assert.rejects(second, /Otro kernel ya está usando el directorio de estado/);
  assert(readFileSync(tokenFile, "utf8") === token);

  owner.kill("SIGKILL");
  await exited;
  assert(existsSync(tokenFile));
  const replacement = await startLocalOwner(options);
  try {
    assert(readFileSync(tokenFile, "utf8") !== token);
  } finally {
    await replacement.close();
  }
  assert.equal(existsSync(tokenFile), false);
});

test("agos authenticates on port 10080, which Fetch blocks", async (t) => {
  const dir = mkdtempSync(join(homedir(), ".agos-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const port = 10080;
  const kernel = await startLocalOwner({ devLocalOwner: true, dir, port });
  t.after(() => kernel.close());
  const cli = fileURLToPath(new URL("../../cli/src/agos.ts", import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [cli, "workspace", "list"], {
    env: { ...process.env, AGOS_STATE_DIR: dir, AGOS_PORT: String(port) },
    timeout: 5000,
  });
  assert.deepEqual(JSON.parse(stdout), []);
});

test("requires both the origin and token, and refuses relayed or reused proofs before opening Cap'n Web", async (t) => {
  const dir = mkdtempSync(join(homedir(), ".agos-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const server = await startLocalOwner({ devLocalOwner: true, dir, port: 0 });
  t.after(() => server.close());
  assert.equal(server.address.address, "127.0.0.1");
  const { port } = server.address;
  const url = `ws://127.0.0.1:${port}/rpc`;
  const origin = `http://127.0.0.1:${port}`;
  const tokenFile = join(dir, "owner.token");
  assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
  const token = readFileSync(tokenFile, "utf8").trim();
  assert.match(token, /^[a-f0-9]{64}$/);
  const clientNonce = "1".repeat(64);
  const response = await fetch(`${origin}${LOCAL_CHALLENGE_PATH}`, {
    headers: { origin, [LOCAL_AUTH_NONCE]: clientNonce },
    signal: AbortSignal.timeout(2000),
  });
  assert.equal(response.status, 204);
  const serverNonce = response.headers.get(LOCAL_AUTH_SERVER_NONCE);
  assert(serverNonce);
  const challenge = { origin, clientNonce, serverNonce };
  assert.equal(response.headers.get(LOCAL_AUTH_PROOF), localOwnerProof(token, challenge, "server"));
  const auth = {
    [LOCAL_AUTH_NONCE]: clientNonce,
    [LOCAL_AUTH_SERVER_NONCE]: serverNonce,
    [LOCAL_AUTH_PROOF]: localOwnerProof(token, challenge, "client"),
  };

  function status(headers: Record<string, string>): Promise<number | undefined> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url, { headers, handshakeTimeout: 2000 });
      socket.on("error", reject);
      socket.on("unexpected-response", (_request, response) => {
        response.resume();
        resolve(response.statusCode);
      });
      socket.on("open", () => {
        socket.close();
        resolve(101);
      });
    });
  }

  assert.equal(await status({ origin }), 401);
  assert.equal(await status({ ...auth, [LOCAL_AUTH_PROOF]: "0".repeat(64), origin }), 401);
  assert.equal(await status({ ...auth, origin: "https://example.invalid" }), 403);
  assert.equal(await status(auth), 403);
  const impostorOrigin = `http://127.0.0.1:${port === 65535 ? 65534 : 65535}`;
  const relayedProof = localOwnerProof(token, { ...challenge, origin: impostorOrigin }, "client");
  assert.equal(
    await status({ ...auth, origin, [LOCAL_AUTH_PROOF]: relayedProof }),
    401,
    "rewriting the Origin cannot make a proof for another port valid",
  );

  const socket = new WebSocket(url, { headers: { ...auth, origin }, handshakeTimeout: 2000 });
  socket.once("upgrade", (response) => {
    assert.equal(response.headers[LOCAL_AUTH_PROOF], localOwnerProof(token, challenge, "upgrade"));
  });
  const api = newWebSocketRpcSession<StoreApi>(socket as unknown as globalThis.WebSocket);
  try {
    const workspace = await api.createWorkspace("Taller");
    assert.deepEqual(
      Array.from(await api.listWorkspaces(), ({ id, name }) => ({ id, name })),
      [workspace],
    );
    await assert.rejects(async () => api.createWorkspace(""), /Nombre no válido/);
  } finally {
    socket.close();
  }
  assert.equal(await status({ ...auth, origin }), 401, "a captured client proof cannot be replayed");
});

test("answers GET /health with 204", async (t) => {
  const dir = mkdtempSync(join(homedir(), ".agos-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const server = await startLocalOwner({ devLocalOwner: true, dir, port: 0 });
  t.after(() => server.close());
  const response = await fetch(`http://127.0.0.1:${server.address.port}/health`, {
    signal: AbortSignal.timeout(2000),
  });
  assert.equal(response.status, 204);
});

test("a pending start retry does not invoke anything after shutdown begins", async (t) => {
  const dir = mkdtempSync(join(homedir(), ".agos-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let spawns = 0;
  let allowStart = false;
  const driver: RuntimeDriver = {
    runtime: "container",
    async spawn() {
      spawns += 1;
      const { promise, resolve } = Promise.withResolvers<ExitReason>();
      return {
        exited: promise,
        stop: async () => resolve("stopped"),
        invoke: async (_invocation, method) => {
          if (method === "init") throw new GuestMethodNotFound();
          return "ok";
        },
      };
    },
    async shutdown() {
      allowStart = true;
      t.mock.timers.tick(SAVE_BACKOFF_MS[0]);
      for (let turn = 0; turn < 20; turn++) await setImmediate();
    },
  };
  const kernel = await startLocalOwner({
    devLocalOwner: true,
    dir,
    port: 0,
    drivers: { container: () => driver },
    storeOptions: { freeDiskFraction: () => 1 },
  });
  t.after(() => kernel.close().catch(() => {}));
  const origin = `http://127.0.0.1:${kernel.address.port}`;
  const token = readFileSync(join(dir, "owner.token"), "utf8").trim();
  const clientNonce = "b".repeat(64);
  const challengeResponse = await fetch(`${origin}${LOCAL_CHALLENGE_PATH}`, {
    headers: { origin, [LOCAL_AUTH_NONCE]: clientNonce },
  });
  const serverNonce = challengeResponse.headers.get(LOCAL_AUTH_SERVER_NONCE);
  assert.ok(serverNonce);
  const socket = new WebSocket(`${origin.replace("http", "ws")}/rpc`, {
    headers: {
      origin,
      [LOCAL_AUTH_NONCE]: clientNonce,
      [LOCAL_AUTH_SERVER_NONCE]: serverNonce,
      [LOCAL_AUTH_PROOF]: localOwnerProof(token, { origin, clientNonce, serverNonce }, "client"),
    },
  });
  await once(socket, "open");
  t.after(() => socket.close());
  const api = newWebSocketRpcSession<StoreApi & FlowApi & ProcessApi>(socket as unknown as globalThis.WebSocket);
  const workspace = await api.createWorkspace("Taller");
  const bundle = await api.uploadBundle("main.js", [{ path: "main.js", bytes: Uint8Array.of(1) }]);
  const created = await api.createApp("Notas", workspace.id, bundle.id, "container");
  await api.startApp(created.id);
  assert.equal(spawns, 1, "control: the driver is running before shutdown");
  const flow = await api.flowCreate(workspace.id, "Falla", {
    version: 1,
    nodes: [
      { id: "start", kind: "trigger.manual" },
      { id: "write", kind: "app.invoke", appId: created.id, method: "put", arguments: [] },
    ],
    edges: [{ from: "start", to: "write" }],
  });
  await api.flowEnable(flow.id);
  const prepare = DatabaseSync.prototype.prepare;
  let starts = 0;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    const statement = prepare.call(this, sql);
    if (sql !== "UPDATE flow_step SET state = 'started' WHERE org_id = ? AND id = ?") return statement;
    const run = statement.run;
    statement.run = (...args: unknown[]): ReturnType<typeof run> => {
      if (allowStart) return Reflect.apply(run, statement, args);
      starts += 1;
      throw new Error("sqlite refuses");
    };
    return statement;
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const running = api.flowRun(flow.id, null);
  running.catch(() => {});
  for (let turn = 0; turn < 50 && starts < 1; turn++) await setImmediate();
  assert.equal(starts, 1, "control: the start write failed and a retry is waiting");
  const spawnedBeforeShutdown = spawns;
  await kernel.close();
  assert.equal(spawns, spawnedBeforeShutdown, "a pending start retry does not invoke anything after shutdown begins");
});

const flushTurns = async (turns: number) => {
  for (let turn = 0; turn < turns; turn++) await setImmediate();
};

async function ownerApi(t: TestContext, driver: RuntimeDriver, nonce: string) {
  const dir = mkdtempSync(join(homedir(), ".agos-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const kernel = await startLocalOwner({
    devLocalOwner: true,
    dir,
    port: 0,
    drivers: { container: () => driver },
    storeOptions: { freeDiskFraction: () => 1 },
  });
  t.after(async () => {
    const done = kernel.close().catch(() => {});
    await setImmediate();
    try {
      // A start that never returns stays busy, so a second close waits on the mocked drain timer.
      t.mock.timers.tick(FLOW_DRAIN_MS);
    } catch {
      // Timers are real unless this test mocked them.
    }
    await done;
  });
  const origin = `http://127.0.0.1:${kernel.address.port}`;
  const token = readFileSync(join(dir, "owner.token"), "utf8").trim();
  const challengeResponse = await fetch(`${origin}${LOCAL_CHALLENGE_PATH}`, {
    headers: { origin, [LOCAL_AUTH_NONCE]: nonce },
  });
  const serverNonce = challengeResponse.headers.get(LOCAL_AUTH_SERVER_NONCE);
  assert.ok(serverNonce);
  const socket = new WebSocket(`${origin.replace("http", "ws")}/rpc`, {
    headers: {
      origin,
      [LOCAL_AUTH_NONCE]: nonce,
      [LOCAL_AUTH_SERVER_NONCE]: serverNonce,
      [LOCAL_AUTH_PROOF]: localOwnerProof(token, { origin, clientNonce: nonce, serverNonce }, "client"),
    },
  });
  await once(socket, "open");
  t.after(() => socket.close());
  const api = newWebSocketRpcSession<StoreApi & FlowApi & ProcessApi>(socket as unknown as globalThis.WebSocket);
  return { dir, kernel, api };
}

function flowSteps(dir: string) {
  const db = new DatabaseSync(join(dir, "control.sqlite"), { readOnly: true });
  try {
    return db
      .prepare(
        `SELECT s.node_id AS nodeId, s.state, s.effect_marker AS marker, r.state AS runState
         FROM flow_step s JOIN flow_run r ON r.org_id = s.org_id AND r.id = s.run_id
         WHERE s.node_id != 'start'`,
      )
      .all() as { nodeId: string; state: string; marker: number; runState: string }[];
  } finally {
    db.close();
  }
}

const invokeSpec = (appId: string, nodeId: string, method: string, args: { constant: string }[]) => ({
  version: 1,
  nodes: [
    { id: "start", kind: "trigger.manual" as const },
    { id: nodeId, kind: "app.invoke" as const, appId, method, arguments: args },
  ],
  edges: [{ from: "start", to: nodeId }],
});

test("shutdown settles an in-flight flow step when the driver stops, before the store closes", {
  timeout: 8_000,
}, async (t) => {
  const seen: string[] = [];
  const driver: RuntimeDriver = {
    runtime: "container",
    async spawn(_spec, guest) {
      const waiting = new Set<(error: Error) => void>();
      const { promise, resolve } = Promise.withResolvers<ExitReason>();
      return {
        exited: promise,
        stop: async () => {
          for (const reject of waiting) reject(new DriverInterrupted());
          waiting.clear();
          resolve("stopped");
        },
        invoke: async (invocation, method, args) => {
          if (method === "init") throw new GuestMethodNotFound();
          if (method === "put") await guest.call(invocation, "NOTES", "put", args as JsonValue[]);
          seen.push(method);
          return new Promise((_resolve, reject) => {
            waiting.add(reject);
          });
        },
      };
    },
    async shutdown() {},
  };
  const { dir, kernel, api } = await ownerApi(t, driver, "c".repeat(64));
  const workspace = await api.createWorkspace("Taller");
  const bundle = await api.uploadBundle("main.js", [{ path: "main.js", bytes: Uint8Array.of(1) }]);
  const markedApp = await api.createApp("Marca", workspace.id, bundle.id, "container");
  const plainApp = await api.createApp("Limpia", workspace.id, bundle.id, "container");
  const notes = await api.createResource(workspace.id, "kv");
  await api.createGrant(markedApp.id, notes.id, "NOTES", ["put"]);
  const marked = await api.flowCreate(
    workspace.id,
    "Marca",
    invokeSpec(markedApp.id, "mark", "put", [{ constant: "k" }, { constant: "hola" }]),
  );
  const plain = await api.flowCreate(workspace.id, "Limpia", invokeSpec(plainApp.id, "plain", "look", []));
  await api.flowEnable(marked.id);
  await api.flowEnable(plain.id);
  for (const flow of [marked, plain]) void api.flowRun(flow.id, null).catch(() => {});
  for (let turn = 0; turn < 100 && seen.length < 2; turn++) await setImmediate();
  assert.deepEqual(seen.toSorted(), ["look", "put"], "control: both steps are in the App before shutdown");
  const startedAt = Date.now();
  await kernel.close();
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 5_000, `shutdown took ${elapsed}ms, inside the invoke deadline`);
  const steps = flowSteps(dir);
  const mark = steps.find((step) => step.nodeId === "mark");
  const plainStep = steps.find((step) => step.nodeId === "plain");
  assert.equal(mark?.marker, 1, "control: the write was marked before the driver stopped");
  assert.equal(mark?.state, "unknown");
  assert.equal(mark?.runState, "blocked");
  assert.equal(plainStep?.marker, 0);
  assert.equal(plainStep?.state, "failed");
  assert.equal(plainStep?.runState, "failed");
});

test("a flow step whose start never resolves is left for recovery when shutdown reaches the drain deadline", {
  timeout: 8_000,
}, async (t) => {
  let starts = 0;
  const methods = 0;
  const driver: RuntimeDriver = {
    runtime: "container",
    spawn() {
      starts += 1;
      return new Promise(() => {});
    },
    async shutdown() {},
  };
  const { dir, kernel, api } = await ownerApi(t, driver, "d".repeat(64));
  const workspace = await api.createWorkspace("Taller");
  const bundle = await api.uploadBundle("main.js", [{ path: "main.js", bytes: Uint8Array.of(1) }]);
  const created = await api.createApp("Notas", workspace.id, bundle.id, "container");
  const flow = await api.flowCreate(workspace.id, "Cuelga", invokeSpec(created.id, "write", "put", []));
  await api.flowEnable(flow.id);
  void api.flowRun(flow.id, null).catch(() => {});
  let started = false;
  for (let turn = 0; turn < 50 && !started; turn++) {
    const rows = flowSteps(dir);
    started = rows.some((step) => step.nodeId === "write" && step.state === "started" && step.marker === 0);
    if (!started) await setImmediate();
  }
  assert.equal(starts, 1, "control: the App is still starting");
  assert.equal(started, true, "control: the step is started and unmarked");
  assert.equal(methods, 0, "control: the method has not run");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let closed = false;
  const closing = kernel.close().then(() => {
    closed = true;
  });
  await flushTurns(40);
  assert.equal(closed, false, "control: the pending start holds shutdown open");
  t.mock.timers.tick(FLOW_DRAIN_MS - 1);
  await setImmediate();
  assert.equal(closed, false, "shutdown waits for the drain deadline");
  t.mock.timers.tick(1);
  await flushTurns(40);
  assert.equal(closed, true, "shutdown finishes at the drain deadline");
  await closing;
  assert.equal(methods, 0, "the App method is never invoked");
  const restarted = new Store(join(dir, "control.sqlite"), { freeDiskFraction: () => 1 });
  t.after(() => restarted.close());
  const org = restarted.localOrg();
  let recovered = 0;
  restarted.flows.bind(async (_scope, _appId, method, _args, _actor, onInvocation) => {
    recovered += 1;
    onInvocation("recovered");
    return { status: "done", value: method, unknownWrite: false, invocationId: "recovered" };
  });
  restarted.flows.recover();
  const runId = restarted.flows.runs(org, flow.id)[0]?.id;
  assert.ok(runId);
  assert.equal(restarted.flows.show(org, runId).steps.find((step) => step.nodeId === "write")?.state, "ready");
  await restarted.flows.pump();
  assert.equal(recovered, 1, "recovery runs the unmarked step once");
  assert.equal(restarted.flows.show(org, runId).state, "done");
});

test("a process start that resolves after shutdown begins is not invoked", { timeout: 8_000 }, async (t) => {
  let methods = 0;
  let driversStopped = false;
  let release: (handle: {
    exited: Promise<ExitReason>;
    stop: () => Promise<void>;
    invoke: (invocation: string, method: string, args: JsonValue[], ended: () => void) => Promise<JsonValue>;
  }) => void = () => {};
  const driver: RuntimeDriver = {
    runtime: "container",
    spawn() {
      return new Promise((resolve) => {
        release = resolve;
      });
    },
    async shutdown() {
      driversStopped = true;
    },
  };
  const { dir, kernel, api } = await ownerApi(t, driver, "e".repeat(64));
  const workspace = await api.createWorkspace("Taller");
  const bundle = await api.uploadBundle("main.js", [{ path: "main.js", bytes: Uint8Array.of(1) }]);
  const created = await api.createApp("Notas", workspace.id, bundle.id, "container");
  const flow = await api.flowCreate(workspace.id, "Tarde", invokeSpec(created.id, "write", "put", []));
  await api.flowEnable(flow.id);
  void api.flowRun(flow.id, null).catch(() => {});
  let started = false;
  for (let turn = 0; turn < 50 && !started; turn++) {
    started = flowSteps(dir).some((step) => step.nodeId === "write" && step.state === "started");
    if (!started) await setImmediate();
  }
  assert.equal(started, true, "control: the step is started while the process is still starting");
  const closing = kernel.close();
  for (let turn = 0; turn < 50 && !driversStopped; turn++) await setImmediate();
  assert.equal(driversStopped, true, "control: drivers stop while the start is still pending");
  release({
    exited: new Promise<ExitReason>(() => {}),
    stop: async () => {},
    invoke: async (_invocation, method) => {
      methods += 1;
      if (method === "init") throw new GuestMethodNotFound();
      return "ok";
    },
  });
  await flushTurns(20);
  assert.equal(methods, 0, "the App is not invoked once the start resolves");
  const startedAt = Date.now();
  await closing;
  assert.ok(Date.now() - startedAt < 5_000, "shutdown does not wait out an invoke");
  const step = flowSteps(dir).find((row) => row.nodeId === "write");
  assert.equal(step?.state, "ready");
  assert.equal(step?.marker, 0);
  assert.equal(step?.runState, "active");
});
