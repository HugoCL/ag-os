import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExitReason, GuestCalls, ProcessSpec, RuntimeDriver } from "../../protocol/src/index.ts";
import { Kernel } from "./kernel.ts";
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

function fixture(t: { after(fn: () => void | Promise<void>): void }) {
  const dir = mkdtempSync(join(homedir(), ".agos-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, "control.sqlite"));
  const org = store.createOrg();
  const workspace = store.createWorkspace(org, "Taller");
  const bundle = store.uploadBundle(org, "main.js", [{ path: "main.js", bytes: Uint8Array.of(1) }]);
  const { driver, spawned } = fakeDriver();
  const kernel = new Kernel(store, { container: () => driver });
  t.after(async () => {
    await kernel.shutdown();
    await store.close();
  });
  const app = (name: string) => {
    const created = store.createApp(org, name, workspace.id, bundle.id, "container");
    const resource = store.createResource(org, workspace.id, "kv");
    store.createGrant(org, created.id, resource.id, "NOTES", ["get", "put"]);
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
});
