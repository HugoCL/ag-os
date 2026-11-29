import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExitReason, GuestCalls, ProcessSpec, RuntimeDriver } from "../../protocol/src/index.ts";
import { GuestError } from "../../protocol/src/index.ts";
import { Kernel, type KernelOptions } from "./kernel.ts";
import { Store } from "./store.ts";

function fakeDriver() {
  const spawned: { spec: ProcessSpec; calls: GuestCalls; exit(reason: ExitReason): void }[] = [];
  const driver: RuntimeDriver = {
    runtime: "container",
    async spawn(spec, calls) {
      let exit: (reason: ExitReason) => void = () => {};
      const exited = new Promise<ExitReason>((resolve) => {
        exit = resolve;
      });
      spawned.push({ spec, calls, exit });
      return {
        exited,
        invoke: async (method, args) => {
          const result = await calls.call("NOTES", method, args);
          return result.status === "done" ? result.value : result.status;
        },
        stop: async () => exit("stopped"),
      };
    },
    shutdown: async () => {},
  };
  return { driver, spawned };
}

function fixture(t: { after(fn: () => void | Promise<void>): void }, options?: KernelOptions) {
  const dir = mkdtempSync(join(homedir(), ".agos-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, "control.sqlite"));
  const org = store.createOrg();
  const workspace = store.createWorkspace(org, "Taller");
  const bundle = store.uploadBundle(org, "main.js", [{ path: "main.js", bytes: Uint8Array.of(1) }]);
  const { driver, spawned } = fakeDriver();
  const kernel = new Kernel(store, { container: () => driver }, options);
  t.after(async () => {
    await kernel.shutdown();
    await store.close();
  });
  const app = (name: string, approval: "auto" | "manual" = "auto") => {
    const created = store.createApp(org, name, workspace.id, bundle.id, "container");
    const resource = store.createResource(org, workspace.id, "kv");
    store.createGrant(org, created.id, resource.id, "NOTES", ["get", "put"], approval);
    return created;
  };
  return { store, org, kernel, spawned, app };
}

test("hands each driver process a GuestCalls bound to that process", async (t) => {
  const { store, org, kernel, spawned, app } = fixture(t);
  store.setLimit(org, "memoryBytes", 128 * 1024 * 1024);
  const first = await kernel.startApp(org, app("Una").id);
  const second = await kernel.startApp(org, app("Otra").id);
  assert.deepEqual(spawned[0]?.spec.bindings, ["NOTES"]);
  assert.equal(spawned[0]?.spec.bundle.entry, "main.js");
  assert.equal(spawned[0]?.spec.limits.memoryBytes, 128 * 1024 * 1024);
  assert.equal(spawned[0]?.calls.call.length, 3);
  await spawned[0]?.calls.call("NOTES", "put", ["k", "de la primera"]);
  assert.deepEqual(await spawned[1]?.calls.call("NOTES", "get", ["k"]), { status: "done", value: null });
  assert.deepEqual(await spawned[0]?.calls.call("NOTES", "get", ["k"]), { status: "done", value: "de la primera" });
  const calls = store.listAudit(org).filter((event) => event.kind === "capability.call");
  assert.deepEqual(
    calls.map((event) => event.subjectId),
    [first.id, second.id, first.id],
  );
  assert.equal(await kernel.invoke(org, second.id, "get", ["k"]), null);
});

test("stops a process, refuses later invokes, and audits a protocol violation", async (t) => {
  const { store, org, kernel, spawned, app } = fixture(t);
  const one = await kernel.startApp(org, app("Una").id);
  const two = await kernel.startApp(org, app("Otra").id);
  assert.deepEqual(await kernel.stopProcess(org, one.id), one);
  await assert.rejects(kernel.invoke(org, one.id, "get", ["k"]), { message: "Proceso no disponible." });
  await assert.rejects(kernel.stopProcess(org, one.id), { message: "Proceso no disponible." });
  assert.deepEqual(await spawned[0]?.calls.call("NOTES", "get", ["k"]), {
    status: "error",
    code: "process_stopped",
    message: "El proceso está detenido.",
  });
  spawned[1]?.exit("protocol_violation");
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(kernel.invoke(org, two.id, "get", ["k"]), { message: "Proceso no disponible." });
  const stops = store.listAudit(org).filter((event) => event.kind === "process.stop");
  assert.deepEqual(
    stops.map((event) => [event.subjectId, event.detail]),
    [
      [one.id, { reason: "stopped" }],
      [two.id, { reason: "protocol_violation" }],
    ],
  );
  const otherOrg = store.createOrg();
  await assert.rejects(kernel.invoke(otherOrg, two.id, "get", []), { message: "Proceso no disponible." });
  assert.equal(store.getProcess(org, two.id)?.exitReason, "protocol_violation");
});

test("enforces per-process concurrency and rate limits independently across apps", async (t) => {
  const dir = mkdtempSync(join(homedir(), ".agos-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, "control.sqlite"));
  const org = store.createOrg();
  const workspace = store.createWorkspace(org, "Taller");
  const bundle = store.uploadBundle(org, "main.js", [{ path: "main.js", bytes: Uint8Array.of(1) }]);
  const { driver, spawned } = fakeDriver();
  let now = 0;
  store.setLimit(org, "maxConcurrentCalls", 4);
  const kernel = new Kernel(
    store,
    { container: () => driver },
    { limits: { maxConcurrentCalls: 5, maxCallsPerSecond: 6 }, clock: () => now },
  );
  t.after(async () => {
    await kernel.shutdown();
    store.close();
  });
  const makeApp = (name: string) => {
    const created = store.createApp(org, name, workspace.id, bundle.id, "container");
    const resource = store.createResource(org, workspace.id, "kv");
    store.createGrant(org, created.id, resource.id, "NOTES", ["get", "put"]);
    return created;
  };
  await kernel.startApp(org, makeApp("Hostil").id);
  await kernel.startApp(org, makeApp("Sana").id);

  // 6 concurrent calls: 4 succeed, 2 refused with too_many_concurrent_calls.
  const burst = await Promise.all(Array.from({ length: 6 }, () => spawned[0]?.calls.call("NOTES", "get", ["k"])));
  assert.equal(burst.filter((r) => r?.status === "done").length, 4);
  assert.equal(burst.filter((r) => r?.status === "error" && r.code === "too_many_concurrent_calls").length, 2);

  // 2 more sequential calls exhaust the 6/s bucket; the 7th is rate_limited.
  assert.equal((await spawned[0]?.calls.call("NOTES", "get", ["k"]))?.status, "done");
  assert.equal((await spawned[0]?.calls.call("NOTES", "get", ["k"]))?.status, "done");
  assert.deepEqual(await spawned[0]?.calls.call("NOTES", "get", ["k"]), {
    status: "error",
    code: "rate_limited",
    message: "Límite de llamadas excedido.",
  });

  // The second app has its own bucket and is unaffected.
  assert.deepEqual(await spawned[1]?.calls.call("NOTES", "get", ["k"]), { status: "done", value: null });
  now += 1000;
  assert.equal((await spawned[0]?.calls.call("NOTES", "get", ["k"]))?.status, "done");

  const auditedCodes = store
    .listAudit(org)
    .filter((event) => event.kind === "capability.call" && event.subjectId === spawned[0]?.spec.processId)
    .map((event) => (event.detail as { code?: string } | null)?.code)
    .filter(Boolean);
  assert.equal(auditedCodes.filter((code) => code === "too_many_concurrent_calls").length, 1);
  assert.equal(auditedCodes.filter((code) => code === "rate_limited").length, 1);
});

test("a write that becomes pending still consumes a guest call slot", async (t) => {
  const { store, org, kernel, spawned, app } = fixture(t, { limits: { maxCallsPerSecond: 1 }, clock: () => 0 });
  await kernel.startApp(org, app("Manual", "manual").id);
  const guest = spawned[0];
  assert.ok(guest);
  assert.equal((await guest.calls.call("NOTES", "put", ["k", 1])).status, "pending");
  const next = await guest.calls.call("NOTES", "put", ["k", 2]);
  assert.equal(next.status, "error");
  assert.equal(next.code, "rate_limited");
  assert.equal(store.listActions(org).length, 1);
});

test("reconciles stale running processes on kernel restart so process quotas recover", async (t) => {
  const store = new Store(":memory:", { limits: { workspaceProcesses: 1, hostProcesses: 1 } });
  const org = store.createOrg();
  const workspace = store.createWorkspace(org, "Principal");
  const bundle = store.uploadBundle(org, "index.js", [
    { path: "index.js", bytes: new TextEncoder().encode("export {}") },
  ]);
  const app = store.createApp(org, "Notas", workspace.id, bundle.id, "container");

  // Simulate an abrupt crash leaving a running row that fills the workspace and host quota.
  const orphan = store.startProcess(org, app.id).process;
  assert.throws(() => store.startProcess(org, app.id), /Límite de procesos del workspace/);

  const { driver } = fakeDriver();
  const restarted = new Kernel(store, { container: () => driver });
  t.after(async () => {
    await restarted.shutdown();
    store.close();
  });

  assert.equal(store.getProcess(org, orphan.id)?.state, "stopped");
  assert.equal(store.getProcess(org, orphan.id)?.exitReason, "kernel_restarted");
  const fresh = await restarted.startApp(org, app.id);
  assert.equal(store.getProcess(org, fresh.id)?.state, "running");
});

test("records detected exit reason when a guest fails before ready", async (t) => {
  const store = new Store(":memory:");
  const org = store.createOrg();
  const workspace = store.createWorkspace(org, "Principal");
  const bundle = store.uploadBundle(org, "index.js", [
    { path: "index.js", bytes: new TextEncoder().encode("export {}") },
  ]);
  const app = store.createApp(org, "OomAlIniciar", workspace.id, bundle.id, "container");
  const driver: RuntimeDriver = {
    runtime: "container",
    async spawn() {
      throw new GuestError("oom", "La app no pudo iniciar.");
    },
    async shutdown() {},
  };
  const kernel = new Kernel(store, { container: () => driver });
  t.after(async () => {
    await kernel.shutdown();
    store.close();
  });

  await assert.rejects(() => kernel.startApp(org, app.id), /La app no pudo iniciar/);
  const stopEvent = store.listAudit(org).find((e) => e.kind === "process.stop");
  assert.deepEqual(stopEvent?.detail, { reason: "oom" });
  assert.equal(store.getProcess(org, stopEvent?.subjectId as never)?.exitReason, "oom");
});
