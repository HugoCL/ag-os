import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type {
  CallResult,
  ExitReason,
  GuestCalls,
  ProcessSpec,
  RuntimeDriver,
  UserId,
} from "../../protocol/src/index.ts";
import { GuestError } from "../../protocol/src/index.ts";
import { Kernel, type KernelOptions } from "./kernel.ts";
import { type InvocationActor, LOCAL_OWNER, Store } from "./store.ts";

type Spawned = {
  spec: ProcessSpec;
  calls: GuestCalls;
  /** The invocation id of every `invoke` the process got, in order, except the ones of `init`. */
  invocations: string[];
  /** The invocation id of every `init` the process got. An App with no `init` answers like the shim does. */
  inits: string[];
  /** Invocations of the method `hold`, which stay in flight until released or until the process is stopped. */
  held: { invocation: string; release(): void; fail(): void }[];
  /** The answers to the calls that `result-then-call` and `call-then-result` made in the same tick as their result. */
  sameTick: Promise<CallResult>[];
  stops: number;
  exit(reason: ExitReason): void;
};

/**
 * A driver whose guest calls the capability `NOTES.<method>` for each invoke, under the invocation id that it got.
 * The method `hold` keeps its invocation in flight, so a test can make calls the way a guest does. The methods
 * `result-then-call` and `call-then-result` play a driver that takes a result frame and a call frame from one chunk:
 * it tells the kernel that the invoke ended, and handles the next frame in the same tick, before any continuation runs.
 */
function fakeDriver() {
  const spawned: Spawned[] = [];
  const driver: RuntimeDriver = {
    runtime: "container",
    async spawn(spec, calls) {
      let exit: (reason: ExitReason) => void = () => {};
      const exited = new Promise<ExitReason>((resolve) => {
        exit = resolve;
      });
      const guest: Spawned = { spec, calls, invocations: [], inits: [], held: [], sameTick: [], stops: 0, exit };
      spawned.push(guest);
      return {
        exited,
        invoke: async (invocation, method, args, ended) => {
          if (method === "init") {
            guest.inits.push(invocation);
            throw new GuestError("unknown_method", "Método desconocido.");
          }
          guest.invocations.push(invocation);
          if (method === "timeout") throw new GuestError("timeout", "La app no respondió a tiempo.");
          if (method === "result-then-call") {
            ended();
            guest.sameTick.push(calls.call(invocation, "NOTES", "get", ["k"]));
            return "result";
          }
          if (method === "call-then-result") {
            guest.sameTick.push(calls.call(invocation, "NOTES", "get", ["k"]));
            ended();
            return "result";
          }
          if (method === "hold") {
            await new Promise<void>((release, reject) =>
              guest.held.push({
                invocation,
                release,
                fail: () => reject(new GuestError("process_exited", "El proceso terminó.")),
              }),
            );
            return null;
          }
          const result = await calls.call(invocation, "NOTES", method, args);
          return result.status === "done" ? result.value : result.status;
        },
        stop: async () => {
          guest.stops++;
          for (const live of guest.held) live.fail();
          exit("stopped");
        },
      };
    },
    shutdown: async () => {},
  };
  return { driver, spawned };
}

/** Starts an invocation that stays in flight, and returns its id and a way to end it. */
async function hold(
  kernel: Kernel,
  scope: Parameters<Kernel["invoke"]>[0],
  guest: Spawned,
  actor?: InvocationActor,
  readOnly = false,
) {
  const processId = guest.spec.processId;
  const before = guest.held.length;
  const ended = kernel.invoke(scope, processId, "hold", [], { actor, readOnly });
  while (guest.held.length === before) await new Promise((resolve) => setImmediate(resolve));
  const live = guest.held[before] as Spawned["held"][number];
  return { invocation: live.invocation, ended, release: live.release };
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
  assert.equal(spawned[0]?.calls.call.length, 4);
  const firstGuest = spawned[0] as Spawned;
  const secondGuest = spawned[1] as Spawned;
  const live = [await hold(kernel, org, firstGuest), await hold(kernel, org, secondGuest)] as const;
  await firstGuest.calls.call(live[0].invocation, "NOTES", "put", ["k", "de la primera"]);
  assert.deepEqual(await secondGuest.calls.call(live[1].invocation, "NOTES", "get", ["k"]), {
    status: "done",
    value: null,
  });
  assert.deepEqual(await firstGuest.calls.call(live[0].invocation, "NOTES", "get", ["k"]), {
    status: "done",
    value: "de la primera",
  });
  for (const item of live) item.release();
  await Promise.all(live.map((item) => item.ended));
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
  assert.deepEqual(await spawned[0]?.calls.call("an-old-invocation", "NOTES", "get", ["k"]), {
    status: "error",
    code: "no_invocation",
    message: "La llamada no pertenece a una invocación en curso.",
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
  const hostile = await hold(kernel, org, spawned[0] as Spawned);
  const healthy = await hold(kernel, org, spawned[1] as Spawned);
  const callHostile = () => spawned[0]?.calls.call(hostile.invocation, "NOTES", "get", ["k"]);

  // 6 concurrent calls: 4 succeed, 2 refused with too_many_concurrent_calls.
  const burst = await Promise.all(Array.from({ length: 6 }, callHostile));
  assert.equal(burst.filter((r) => r?.status === "done").length, 4);
  assert.equal(burst.filter((r) => r?.status === "error" && r.code === "too_many_concurrent_calls").length, 2);

  // 2 more sequential calls exhaust the 6/s bucket; the 7th is rate_limited.
  assert.equal((await callHostile())?.status, "done");
  assert.equal((await callHostile())?.status, "done");
  assert.deepEqual(await callHostile(), {
    status: "error",
    code: "rate_limited",
    message: "Límite de llamadas excedido.",
  });

  // The second app has its own bucket and is unaffected.
  assert.deepEqual(await spawned[1]?.calls.call(healthy.invocation, "NOTES", "get", ["k"]), {
    status: "done",
    value: null,
  });
  now += 1000;
  assert.equal((await callHostile())?.status, "done");
  hostile.release();
  healthy.release();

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
  const { invocation, release, ended } = await hold(kernel, org, guest);
  assert.equal((await guest.calls.call(invocation, "NOTES", "put", ["k", 1])).status, "pending");
  const next = await guest.calls.call(invocation, "NOTES", "put", ["k", 2]);
  assert.equal(next.status, "error");
  assert.equal(next.code, "rate_limited");
  assert.equal(store.listActions(org).length, 1);
  release();
  await ended;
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

const VIOLATION = {
  status: "error",
  code: "no_invocation",
  message: "La llamada no pertenece a una invocación en curso.",
};

const person = (userId: string, level: "owner" | "user" | "reader" = "owner"): InvocationActor => ({
  kind: "person",
  userId: userId as UserId,
  level,
});

function violations(store: Store, org: Parameters<Store["listAudit"]>[0], processId: string) {
  const events = store.listAudit(org).filter((event) => event.subjectId === processId);
  return {
    refused: events.filter(
      (event) => event.kind === "capability.call" && (event.detail as { code?: string }).code === "no_invocation",
    ),
    stops: events.filter((event) => event.kind === "process.stop").map((event) => event.detail),
  };
}

test("mints a random invocation id for each invoke and hands it to the driver", async (t) => {
  const { org, kernel, spawned, app } = fixture(t);
  const guest = await kernel.startApp(org, app("Una").id);
  await kernel.invoke(org, guest.id, "get", ["k"]);
  await kernel.invoke(org, guest.id, "get", ["k"]);
  const other = await kernel.startApp(org, app("Otra").id);
  await kernel.invoke(org, other.id, "get", ["k"]);
  const ids = spawned.flatMap((entry) => entry.invocations);
  assert.equal(ids.length, 3);
  assert.equal(new Set(ids).size, 3, "no id repeats across invokes or processes");
  for (const id of ids) assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test("a call that names the live invocation succeeds, and the audit event names its actor", async (t) => {
  const { store, org, kernel, spawned, app } = fixture(t);
  const guest = await kernel.startApp(org, app("Una").id);
  assert.equal(await kernel.invoke(org, guest.id, "get", ["k"]), null);
  const [call] = store.listAudit(org).filter((event) => event.kind === "capability.call");
  assert.ok(call);
  assert.equal(call.actorId, "local-owner");
  assert.deepEqual((call.detail as { actor: unknown }).actor, LOCAL_OWNER);
  assert.deepEqual(violations(store, org, guest.id).stops, []);
  assert.equal(spawned[0]?.stops, 0);
});

test("a person of an organization is the owner actor of their invocations", async (t) => {
  const store = new Store(":memory:");
  const org = store.createOrg();
  const token = store.identity.signIn(
    org,
    "https://issuer.example",
    "ana",
    "ana@example.test",
    "member",
    Date.now() + 60_000,
  );
  const identity = store.identity.authenticate(org, "https://issuer.example", "session", token);
  assert.ok(identity);
  const { driver } = fakeDriver();
  const kernel = new Kernel(store, { container: () => driver });
  t.after(async () => {
    await kernel.shutdown();
    store.close();
  });
  const workspace = store.createWorkspace(identity, "Taller");
  const bundle = store.uploadBundle(identity, "main.js", [{ path: "main.js", bytes: Uint8Array.of(1) }], workspace.id);
  const app = store.createApp(identity, "Notas", workspace.id, bundle.id, "container");
  const resource = store.createResource(identity, workspace.id, "kv");
  store.createGrant(identity, app.id, resource.id, "NOTES", ["get", "put"]);
  const guest = await kernel.startApp(identity, app.id);
  await kernel.invoke(identity, guest.id, "get", ["k"]);
  const [call] = store.listAudit(org).filter((event) => event.kind === "capability.call");
  assert.ok(call);
  assert.equal(call.actorId, identity.id);
  assert.deepEqual((call.detail as { actor: unknown }).actor, person(identity.id));
});

test("two concurrent invocations of one process are each attributed to their own actor", async (t) => {
  const { store, org, kernel, spawned, app } = fixture(t);
  const guest = await kernel.startApp(org, app("Una").id);
  const ana = person("user-ana");
  const luz = person("user-luz", "reader");
  // Only read-only invocations of one App overlap. The owner's is a view.
  const first = await hold(kernel, org, spawned[0] as Spawned, ana, true);
  const second = await hold(kernel, org, spawned[0] as Spawned, luz);
  assert.notEqual(first.invocation, second.invocation);
  // The later invocation calls first, and the earlier one calls last. Each call keeps the actor of its own id.
  await spawned[0]?.calls.call(second.invocation, "NOTES", "get", ["a"]);
  await spawned[0]?.calls.call(first.invocation, "NOTES", "get", ["b"]);
  await spawned[0]?.calls.call(second.invocation, "NOTES", "get", ["c"]);
  first.release();
  second.release();
  await Promise.all([first.ended, second.ended]);
  const calls = store.listAudit(org).filter((event) => event.kind === "capability.call");
  assert.deepEqual(
    calls.map((event) => [event.actorId, (event.detail as { actor: unknown }).actor]),
    [
      ["user-luz", luz],
      ["user-ana", ana],
      ["user-luz", luz],
    ],
  );
  assert.deepEqual(violations(store, org, guest.id).stops, []);
});

test("a call with no invocation id stops the process and audits the violation (control: the live id works)", async (t) => {
  const { store, org, kernel, spawned, app } = fixture(t);
  const guest = await kernel.startApp(org, app("Una").id);
  const sibling = await kernel.startApp(org, app("Otra").id);
  const live = await hold(kernel, org, spawned[0] as Spawned);
  const control = await spawned[0]?.calls.call(live.invocation, "NOTES", "get", ["k"]);
  assert.deepEqual(control, { status: "done", value: null });
  assert.equal(store.getProcess(org, guest.id)?.state, "running");

  const forged = await spawned[0]?.calls.call(undefined as unknown as string, "NOTES", "get", ["k"]);
  assert.deepEqual(forged, VIOLATION);
  await live.ended.catch(() => {});
  assert.equal(store.getProcess(org, guest.id)?.state, "stopped");
  assert.equal(store.getProcess(org, guest.id)?.exitReason, "protocol_violation");
  const seen = violations(store, org, guest.id);
  assert.equal(seen.refused.length, 1);
  assert.deepEqual(seen.stops, [{ reason: "protocol_violation" }]);
  assert.equal(spawned[0]?.stops, 1, "the driver was told to stop it");
  assert.equal(store.getProcess(org, sibling.id)?.state, "running", "another process is not affected");
  await assert.rejects(kernel.invoke(org, guest.id, "get", ["k"]), { message: "Proceso no disponible." });
});

test("an id from another process stops the process that named it (control: the id of its own invoke works)", async (t) => {
  const { store, org, kernel, spawned, app } = fixture(t);
  const guest = await kernel.startApp(org, app("Una").id);
  const sibling = await kernel.startApp(org, app("Otra").id);
  const mine = await hold(kernel, org, spawned[0] as Spawned);
  const theirs = await hold(kernel, org, spawned[1] as Spawned);
  assert.deepEqual(await spawned[0]?.calls.call(mine.invocation, "NOTES", "get", ["k"]), {
    status: "done",
    value: null,
  });
  assert.deepEqual(await spawned[0]?.calls.call(theirs.invocation, "NOTES", "get", ["k"]), VIOLATION);
  assert.equal(store.getProcess(org, guest.id)?.exitReason, "protocol_violation");
  assert.equal(store.getProcess(org, sibling.id)?.state, "running");
  assert.equal(violations(store, org, guest.id).refused.length, 1);
  assert.equal(violations(store, org, sibling.id).refused.length, 0, "the owner of the id did nothing wrong");
  theirs.release();
  await theirs.ended;
  mine.release();
  await mine.ended.catch(() => {});
});

test("a call that names an invocation after its result is a protocol violation", async (t) => {
  const { store, org, kernel, spawned, app } = fixture(t);
  const guest = await kernel.startApp(org, app("Una").id);
  const ended = await hold(kernel, org, spawned[0] as Spawned);
  ended.release();
  await ended.ended;
  const live = await hold(kernel, org, spawned[0] as Spawned);
  assert.deepEqual(await spawned[0]?.calls.call(live.invocation, "NOTES", "get", ["k"]), {
    status: "done",
    value: null,
  });
  assert.equal(store.getProcess(org, guest.id)?.state, "running", "control: the live invocation is accepted");
  assert.deepEqual(await spawned[0]?.calls.call(ended.invocation, "NOTES", "get", ["k"]), VIOLATION);
  assert.equal(store.getProcess(org, guest.id)?.exitReason, "protocol_violation");
  assert.deepEqual(violations(store, org, guest.id).stops, [{ reason: "protocol_violation" }]);
  live.release();
  await live.ended.catch(() => {});
});

test("an invoke that ends in a timeout closes admission for its invocation", async (t) => {
  const { store, org, kernel, spawned, app } = fixture(t);
  const guest = await kernel.startApp(org, app("Una").id);
  const driver = spawned[0] as Spawned;
  const live = await hold(kernel, org, driver);
  assert.equal((await driver.calls.call(live.invocation, "NOTES", "get", ["k"])).status, "done", "control: it is open");
  live.release();
  await live.ended;
  await assert.rejects(kernel.invoke(org, guest.id, "timeout", []), { message: "La app no respondió a tiempo." });
  const timedOut = driver.invocations.at(-1) as string;
  assert.notEqual(timedOut, live.invocation);
  assert.deepEqual(await driver.calls.call(timedOut, "NOTES", "get", ["k"]), VIOLATION);
  assert.equal(store.getProcess(org, guest.id)?.exitReason, "protocol_violation");
});

test("the invoke waits for the calls that the kernel already accepted", async (t) => {
  const { store, org, kernel, spawned, app } = fixture(t);
  const guest = await kernel.startApp(org, app("Una").id);
  const dispatch = store.dispatch.bind(store);
  store.dispatch = async (...args: Parameters<Store["dispatch"]>) => {
    await new Promise((resolve) => setTimeout(resolve, 40));
    return dispatch(...args);
  };
  const driver = spawned[0] as Spawned;
  // The guest sends a call and then its result, without waiting for the answer to the call.
  const holdOpen = await hold(kernel, org, driver);
  void driver.calls.call(holdOpen.invocation, "NOTES", "put", ["k", "late"]);
  holdOpen.release();
  await holdOpen.ended;
  const done = store
    .listAudit(org)
    .some((event) => event.kind === "capability.call" && (event.detail as { method: string }).method === "put");
  assert.ok(done, "the call settled before the invoke resolved");
  assert.equal(store.getProcess(org, guest.id)?.state, "running");
});

test("a call that follows its invoke's result in the same tick is a protocol violation", async (t) => {
  const { store, org, kernel, spawned, app } = fixture(t);
  const guest = await kernel.startApp(org, app("Una").id);
  assert.equal(await kernel.invoke(org, guest.id, "result-then-call", []), "result");
  assert.deepEqual(await spawned[0]?.sameTick[0], VIOLATION);
  assert.equal(store.getProcess(org, guest.id)?.exitReason, "protocol_violation");
  assert.deepEqual(violations(store, org, guest.id).stops, [{ reason: "protocol_violation" }]);
  const reached = store
    .listAudit(org)
    .filter((event) => event.kind === "capability.call" && (event.detail as { status?: string }).status === "done");
  assert.deepEqual(reached, [], "the call never reached dispatch");
});

test("a call that precedes its invoke's result in the same tick settles before the invoke resolves", async (t) => {
  const { store, org, kernel, spawned, app } = fixture(t);
  const guest = await kernel.startApp(org, app("Una").id);
  const dispatch = store.dispatch.bind(store);
  store.dispatch = async (...args: Parameters<Store["dispatch"]>) => {
    await new Promise((resolve) => setTimeout(resolve, 40));
    return dispatch(...args);
  };
  assert.equal(await kernel.invoke(org, guest.id, "call-then-result", []), "result");
  const settled = store.listAudit(org).filter((event) => event.kind === "capability.call");
  assert.equal(settled.length, 1, "the call settled before the invoke resolved");
  assert.deepEqual(await spawned[0]?.sameTick[0], { status: "done", value: null });
  assert.equal(store.getProcess(org, guest.id)?.state, "running");
  assert.deepEqual(violations(store, org, guest.id).stops, []);
});

for (const failing of ["recordCapabilityRefusal", "endProcess"] as const) {
  test(`a violation stops the process even when ${failing} throws (control: with the audit working it stops too)`, async (t) => {
    const { store, org, kernel, spawned, app } = fixture(t);
    const control = await kernel.startApp(org, app("Control").id);
    assert.deepEqual(await spawned[0]?.calls.call("made-up", "NOTES", "get", ["k"]), VIOLATION);
    assert.equal(spawned[0]?.stops, 1, "control: the stop ran with a working audit");
    assert.equal(store.getProcess(org, control.id)?.exitReason, "protocol_violation");

    const guest = await kernel.startApp(org, app("Una").id);
    const original = store[failing].bind(store) as (...args: never[]) => unknown;
    let thrown = 0;
    (store as unknown as Record<string, unknown>)[failing] = (...args: never[]) => {
      if (failing === "endProcess" && args.length > 1 && (args as unknown[])[1] !== guest.id) return original(...args);
      thrown++;
      throw new Error("disk full");
    };
    await assert.rejects(spawned[1]?.calls.call("made-up", "NOTES", "get", ["k"]) as Promise<unknown>, /disk full/);
    assert.equal(thrown, 1);
    assert.equal(spawned[1]?.stops, 1, "the process was stopped although the audit write failed");
    // A later forged call neither writes again nor stops again.
    assert.deepEqual(await spawned[1]?.calls.call("again", "NOTES", "get", ["k"]), VIOLATION);
    assert.equal(spawned[1]?.stops, 1);
    await assert.rejects(kernel.invoke(org, guest.id, "get", ["k"]), { message: "Proceso no disponible." });
  });
}

/** An app whose driver makes `during` calls while the process starts. No invoke is in flight then. */
function startupFixture(
  t: { after(fn: () => void | Promise<void>): void },
  during: (calls: GuestCalls) => Promise<void>,
) {
  const store = new Store(":memory:");
  const org = store.createOrg();
  const workspace = store.createWorkspace(org, "Taller");
  const bundle = store.uploadBundle(org, "main.js", [{ path: "main.js", bytes: Uint8Array.of(1) }]);
  const app = store.createApp(org, "Una", workspace.id, bundle.id, "container");
  const resource = store.createResource(org, workspace.id, "kv");
  store.createGrant(org, app.id, resource.id, "NOTES", ["get"]);
  const stops = { count: 0 };
  const driver: RuntimeDriver = {
    runtime: "container",
    async spawn(_spec, calls) {
      await during(calls);
      const exited = new Promise<ExitReason>(() => {});
      return {
        exited,
        invoke: async (invocation, _method, args) => {
          const result = await calls.call(invocation, "NOTES", "get", args);
          return result.status === "done" ? result.value : result.status;
        },
        stop: async () => void stops.count++,
      };
    },
    shutdown: async () => {},
  };
  const kernel = new Kernel(store, { container: () => driver });
  t.after(async () => {
    await kernel.shutdown();
    store.close();
  });
  return { store, org, app, kernel, stops };
}

test("a call that names no invocation while the process starts stops it before startApp returns", async (t) => {
  const { store, org, app, kernel, stops } = startupFixture(t, async (calls) => {
    // The guest has not said ready yet, and no invoke is in flight.
    assert.deepEqual(await calls.call("made-up", "NOTES", "get", ["k"]), VIOLATION);
  });
  await assert.rejects(kernel.startApp(org, app.id), { message: "La app no pudo iniciar." });
  assert.equal(stops.count, 1);
  const [process] = store.listAudit(org).filter((event) => event.kind === "process.start");
  assert.ok(process);
  assert.equal(store.getProcess(org, process.subjectId as never)?.exitReason, "protocol_violation");
  assert.deepEqual(violations(store, org, process.subjectId).stops, [{ reason: "protocol_violation" }]);
});

// No id is live while a process starts: the kernel mints one only for an invoke, and an invoke needs a running process.
// So the control is the same start without the forged call, followed by a call under the id of the first invoke.
test("a start without a forged call is not stopped, and the first invoke's id is live (control)", async (t) => {
  const { store, org, app, kernel, stops } = startupFixture(t, async () => {});
  const process = await kernel.startApp(org, app.id);
  assert.equal(stops.count, 0);
  assert.equal(store.getProcess(org, process.id)?.state, "running");
  assert.equal(await kernel.invoke(org, process.id, "get", ["k"]), null, "a call under the live id succeeds");
  assert.equal(store.getProcess(org, process.id)?.state, "running");
  assert.deepEqual(violations(store, org, process.id).stops, []);
});
