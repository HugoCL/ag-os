import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type {
  CallResult,
  ExitReason,
  GuestCalls,
  JsonValue,
  ProcessSpec,
  RuntimeDriver,
  UserId,
} from "../../protocol/src/index.ts";
import { GuestError, GuestMethodNotFound, InvokeTimeout } from "../../protocol/src/index.ts";
import type { ChangeSet } from "./change-sets.ts";
import {
  AccessDeniedError,
  AppBusyError,
  BUSY_MESSAGE,
  InvokeTimeoutError,
  Kernel,
  type KernelOptions,
} from "./kernel.ts";
import { type AccessDecision, type InvocationActor, LOCAL_OWNER, Store } from "./store.ts";

type Guest = {
  spec: ProcessSpec;
  calls: GuestCalls;
  /** Runs when the kernel invokes `init`. With none, the App has no `init` and answers like the shim does. */
  init: ((invocation: string) => Promise<void>) | undefined;
  /** How many times the kernel invoked `init`, and the methods of the other invokes, in order. */
  inits: number;
  methods: string[];
  /** The invocations that wait for `release()`. */
  held: { invocation: string; method: string; release(): void }[];
  stops: number;
  exit(reason: ExitReason): void;
};

/**
 * A driver whose guest does only what the test tells it. `hold` keeps its invocation in flight until released, so a test
 * can make the calls of that invocation by hand, as the shim would. `fail` throws the error of the App.
 */
function fakeDriver() {
  const guests: Guest[] = [];
  const driver: RuntimeDriver = {
    runtime: "container",
    async spawn(spec, calls) {
      let exit: (reason: ExitReason) => void = () => {};
      const exited = new Promise<ExitReason>((resolve) => {
        exit = resolve;
      });
      const guest: Guest = { spec, calls, init: undefined, inits: 0, methods: [], held: [], stops: 0, exit };
      guests.push(guest);
      return {
        exited,
        invoke: async (invocation, method) => {
          if (method === "init") {
            guest.inits++;
            if (!guest.init) throw new GuestMethodNotFound();
            await guest.init(invocation);
            return null;
          }
          guest.methods.push(method);
          if (method === "fail") throw new GuestError("app_error", "La app falló.");
          // The driver's own timeout. An App that sets the code `timeout` itself reaches the kernel as a plain error.
          if (method === "timeout") throw new InvokeTimeout();
          if (method === "app_timeout") throw new GuestError("timeout", "La app dijo que expiró.");
          if (method === "hold") {
            await new Promise<void>((release) => guest.held.push({ invocation, method, release }));
          }
          return method;
        },
        stop: async () => {
          guest.stops++;
          for (const live of guest.held) live.release();
          exit("stopped");
        },
      };
    },
    shutdown: async () => {},
  };
  return { driver, guests };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** Whether the promise settled, after the event loop had a turn. */
async function settled(promise: Promise<unknown>): Promise<boolean> {
  let done = false;
  void promise.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  await tick();
  await tick();
  return done;
}

function fixture(
  t: { after(fn: () => void | Promise<void>): void },
  options?: KernelOptions,
  approval: "auto" | "manual" = "auto",
) {
  const dir = mkdtempSync(join(homedir(), ".agos-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "control.sqlite");
  const store = new Store(path);
  const org = store.createOrg();
  const workspace = store.createWorkspace(org, "Taller");
  const bundle = store.uploadBundle(org, "main.js", [{ path: "main.js", bytes: Uint8Array.of(1) }]);
  const { driver, guests } = fakeDriver();
  const kernel = new Kernel(store, { container: () => driver }, options);
  t.after(async () => {
    await kernel.shutdown();
    await store.close();
  });
  const resource = store.createResource(org, workspace.id, "kv");
  const app = store.createApp(org, "Notas", workspace.id, bundle.id, "container");
  const grant = store.createGrant(org, app.id, resource.id, "NOTES", ["get", "put", "delete"], approval);
  const start = async () => {
    const process = await kernel.startApp(org, app.id);
    return { process, guest: guests.at(-1) as Guest };
  };
  /** Starts an invocation of `method`, and returns its promise. */
  const invoke = (processId: string, method: string, context?: Parameters<Kernel["invoke"]>[4]) =>
    kernel.invoke(org, processId, method, [], context);
  /** Waits until the guest holds one more invocation, and returns it. */
  const parked = async (guest: Guest, count: number) => {
    while (guest.held.length < count) await tick();
    return guest.held[count - 1] as Guest["held"][number];
  };
  const call = (guest: Guest, invocation: string, method: string, ...args: JsonValue[]): Promise<CallResult> =>
    guest.calls.call(invocation, "NOTES", method, args);
  return {
    dir,
    path,
    store,
    org,
    app,
    workspace,
    bundle,
    resource,
    grant,
    kernel,
    guests,
    start,
    invoke,
    parked,
    call,
  };
}

const person = (userId: string, level: "owner" | "user" | "reader" = "owner"): InvocationActor => ({
  kind: "person",
  userId: userId as UserId,
  level,
});

const readOnlyRefusal = { status: "error", code: "read_only_caller", message: "La invocación es de solo lectura." };

test("a reader's put is refused with read_only_caller, and the owner's put in a POST succeeds", async (t) => {
  const { store, org, start, invoke, parked, call } = fixture(t);
  const { process, guest } = await start();
  const luz = person("user-luz", "reader");
  const read = invoke(process.id, "hold", { actor: luz });
  const { invocation, release } = await parked(guest, 1);
  assert.deepEqual(await call(guest, invocation, "put", "a", 1), readOnlyRefusal);
  assert.deepEqual(await call(guest, invocation, "delete", "a"), readOnlyRefusal);
  assert.deepEqual(await call(guest, invocation, "get", "a"), { status: "done", value: null });
  release();
  await read;
  // Control: the same put, as an owner POST operation.
  const write = invoke(process.id, "hold");
  const owner = await parked(guest, 2);
  assert.deepEqual(await call(guest, owner.invocation, "put", "a", 1), { status: "done", value: null });
  owner.release();
  await write;
  const refused = store
    .listAudit(org)
    .filter((event) => (event.detail as { code?: string } | null)?.code === "read_only_caller");
  assert.deepEqual(
    refused.map((event) => event.actorId),
    ["user-luz", "user-luz"],
  );
});

test("a write in the owner's view is refused, and the owner's POST writes", async (t) => {
  const { start, invoke, parked, call } = fixture(t);
  const { process, guest } = await start();
  const view = invoke(process.id, "hold", { readOnly: true });
  const live = await parked(guest, 1);
  assert.deepEqual(await call(guest, live.invocation, "put", "a", 1), readOnlyRefusal);
  assert.deepEqual(await call(guest, live.invocation, "get", "a"), { status: "done", value: null });
  live.release();
  await view;
  const post = invoke(process.id, "hold");
  const owner = await parked(guest, 2);
  assert.deepEqual(await call(guest, owner.invocation, "put", "a", 1), { status: "done", value: null });
  owner.release();
  await post;
});

test("a reader's write on a grant with manual approval is refused and proposes no action", async (t) => {
  const { store, org, start, invoke, parked, call } = fixture(t, undefined, "manual");
  const { process, guest } = await start();
  const read = invoke(process.id, "hold", { actor: person("user-luz", "reader") });
  const live = await parked(guest, 1);
  assert.deepEqual(await call(guest, live.invocation, "put", "a", 1), readOnlyRefusal);
  live.release();
  await read;
  assert.deepEqual(store.listActions(org), []);
  // Control: the owner's write on the same grant proposes an action.
  const write = invoke(process.id, "hold");
  const owner = await parked(guest, 2);
  assert.equal((await call(guest, owner.invocation, "put", "a", 1)).status, "pending");
  owner.release();
  await write;
});

test("a hostile App that names the id of another reader gains nothing from it", async (t) => {
  const { start, invoke, parked, call } = fixture(t);
  const { process, guest } = await start();
  const ana = invoke(process.id, "hold", { actor: person("user-ana", "reader") });
  const luz = invoke(process.id, "hold", { actor: person("user-luz", "reader") });
  const first = await parked(guest, 1);
  const second = await parked(guest, 2);
  // Both are in flight together, and each id belongs to a reader, so whichever it names, a write is refused.
  assert.deepEqual(await call(guest, first.invocation, "put", "a", 1), readOnlyRefusal);
  assert.deepEqual(await call(guest, second.invocation, "put", "a", 1), readOnlyRefusal);
  first.release();
  second.release();
  await Promise.all([ana, luz]);
  // Control: with no reader in flight, a writer's id works, and while it is in flight no other id is.
  const write = invoke(process.id, "hold");
  const owner = await parked(guest, 3);
  assert.deepEqual(await call(guest, owner.invocation, "put", "a", 1), { status: "done", value: null });
  assert.equal(guest.spec.processId, process.id);
  owner.release();
  await write;
  assert.deepEqual(await call(guest, first.invocation, "put", "b", 1), {
    status: "error",
    code: "no_invocation",
    message: "La llamada no pertenece a una invocación en curso.",
  });
});

test("readers of one App overlap in time, and a writer waits for them", async (t) => {
  const { start, invoke, parked } = fixture(t);
  const { process, guest } = await start();
  const readers = [
    invoke(process.id, "hold", { actor: person("user-ana", "reader") }),
    invoke(process.id, "hold", { readOnly: true }),
  ];
  const [first, second] = [await parked(guest, 1), await parked(guest, 2)];
  assert.notEqual(first.invocation, second.invocation, "two readers are in flight at the same time");
  const writer = invoke(process.id, "hold");
  assert.equal(await settled(writer), false);
  assert.equal(guest.held.length, 2, "the writer has not started");
  first.release();
  await readers[0];
  assert.equal(guest.held.length, 2, "one reader still runs, so the writer waits");
  second.release();
  await readers[1];
  const owner = await parked(guest, 3);
  owner.release();
  assert.equal(await writer, "hold");
});

test("a reader waits behind a writer, and a reader that arrives behind a waiting writer waits behind it", async (t) => {
  const { start, invoke, parked } = fixture(t);
  const { process, guest } = await start();
  const reader = invoke(process.id, "hold", { readOnly: true });
  const first = await parked(guest, 1);
  const writer = invoke(process.id, "hold");
  const late = invoke(process.id, "hold", { readOnly: true });
  await tick();
  assert.equal(guest.held.length, 1, "neither the writer nor the late reader started");
  first.release();
  await reader;
  const second = await parked(guest, 2);
  assert.equal(await settled(late), false);
  assert.equal(guest.held.length, 2, "the late reader still waits for the writer");
  second.release();
  await writer;
  const third = await parked(guest, 3);
  third.release();
  await late;
});

test("two processes of one App share one gate", async (t) => {
  const { start, invoke, parked } = fixture(t);
  const one = await start();
  const two = await start();
  const first = invoke(one.process.id, "hold");
  const held = await parked(one.guest, 1);
  const second = invoke(two.process.id, "hold");
  await tick();
  assert.equal(two.guest.held.length, 0, "a writer on the other process waits for the first");
  held.release();
  await first;
  const next = await parked(two.guest, 1);
  next.release();
  await second;
});

test("the gate holds until the calls that the kernel accepted settle, after the result", async (t) => {
  const { store, start, invoke, parked, call } = fixture(t);
  const { process, guest } = await start();
  const dispatch = store.dispatch.bind(store);
  let slowed = true;
  const settledCalls: string[] = [];
  store.dispatch = async (...args: Parameters<Store["dispatch"]>) => {
    if (slowed) await new Promise((resolve) => setTimeout(resolve, 60));
    const result = await dispatch(...args);
    settledCalls.push(args[3]);
    return result;
  };
  let readSet: ChangeSet | undefined;
  const first = invoke(process.id, "hold", {
    onReadSet: (reads) => {
      readSet = reads;
    },
  });
  const live = await parked(guest, 1);
  // The guest sends a call and then its result, without waiting for the answer.
  void call(guest, live.invocation, "get", "late");
  void call(guest, live.invocation, "put", "late", 1);
  const second = invoke(process.id, "hold");
  live.release();
  await tick();
  assert.equal(guest.held.length, 1, "the next writer has not started: the call is still in flight");
  await first;
  slowed = false;
  assert.deepEqual(settledCalls, ["get", "put"], "the call settled before the invoke resolved");
  assert.equal(readSet?.entries[0]?.kind, "kv-key");
  assert.ok(Object.isFrozen(readSet?.entries));
  const next = await parked(guest, 2);
  next.release();
  await second;
});

test("an approved action waits for the writer and never fails with busy", async (t) => {
  const { store, org, start, invoke, parked, call } = fixture(t, undefined, "manual");
  store.setLimit(org, "appInvokeQueuePerActor", 1);
  const { process, guest } = await start();
  const proposing = invoke(process.id, "hold");
  const proposer = await parked(guest, 1);
  const pending = await call(guest, proposer.invocation, "put", "a", 1);
  assert.equal(pending.status, "pending");
  proposer.release();
  await proposing;
  const writing = invoke(process.id, "hold");
  const writer = await parked(guest, 2);
  const actionId = (pending as { actionId: string }).actionId;
  const approval = store.decideAction(org, actionId, "approve");
  const queued = invoke(process.id, "hold");
  await assert.rejects(invoke(process.id, "hold"), AppBusyError, "control: the per-actor bound is full");
  assert.equal(await settled(approval), false, "the approved action waits in the queue, outside the bound");
  assert.equal(store.listActions(org)[0]?.state, "approved");
  writer.release();
  await writing;
  assert.equal((await approval).state, "applied");
  const next = await parked(guest, 3);
  next.release();
  await queued;
});

test("at most 32 invocations wait for one App, and 4 from one actor, then the next fails with busy", async (t) => {
  const { store, org, start, invoke, parked } = fixture(t);
  const { process, guest } = await start();
  const flow = (flowId: string): InvocationActor => ({ kind: "flow", flowId, version: 1, runId: "r", stepId: "s" });
  const holding = invoke(process.id, "hold", { actor: flow("f0") });
  const writer = await parked(guest, 1);
  const waiting: Promise<JsonValue>[] = [];
  for (let n = 0; n < 4; n++) waiting.push(invoke(process.id, "hold", { actor: person("user-ana") }));
  await assert.rejects(invoke(process.id, "hold", { actor: person("user-ana") }), { message: BUSY_MESSAGE });
  // A flow is another actor, and the same user at another level is the same actor.
  waiting.push(invoke(process.id, "hold", { actor: flow("f1") }));
  waiting.push(invoke(process.id, "hold", { readOnly: true, actor: person("user-zoe", "reader") }));
  await assert.rejects(invoke(process.id, "hold", { actor: person("user-ana", "reader") }), AppBusyError);
  for (let n = 0; n < 26; n++) waiting.push(invoke(process.id, "hold", { actor: person(`user-${n}`) }));
  await assert.rejects(invoke(process.id, "hold", { actor: person("user-late") }), AppBusyError, "the 33rd waits no");
  // The process and the invocation that run are not affected.
  assert.equal(store.getProcess(org, process.id)?.state, "running");
  assert.equal(guest.stops, 0);
  writer.release();
  await holding;
  // Everything that waited runs, one by one.
  for (let n = 2; n <= 33; n++) (await parked(guest, n)).release();
  await Promise.all(waiting);
});

test("an admin can lower the queue and per-actor bounds of an org", async (t) => {
  const { store, org, start, invoke, parked } = fixture(t);
  store.setLimit(org, "appInvokeQueue", 1);
  const { process, guest } = await start();
  const first = invoke(process.id, "hold");
  const writer = await parked(guest, 1);
  const waiting = invoke(process.id, "hold", { actor: person("user-ana") });
  await assert.rejects(invoke(process.id, "hold", { actor: person("user-luz") }), AppBusyError);
  writer.release();
  await first;
  (await parked(guest, 2)).release();
  await waiting;
  assert.throws(() => store.setLimit(org, "appInvokeQueue", 33), /fuera de los límites/);
});

test("an invocation that has not started within the invoke limit fails with busy", async (t) => {
  const { start, invoke, parked } = fixture(t, { limits: { invokeMs: 50 } });
  const { process, guest } = await start();
  const first = invoke(process.id, "hold");
  const writer = await parked(guest, 1);
  const started = Date.now();
  await assert.rejects(invoke(process.id, "hold", { readOnly: true }), { message: BUSY_MESSAGE });
  assert.ok(Date.now() - started >= 40, "it waited for the limit");
  // Control: the same invocation, with a free App, starts at once.
  writer.release();
  await first;
  const control = invoke(process.id, "hold", { readOnly: true });
  (await parked(guest, 2)).release();
  assert.equal(await control, "hold");
});

test("an error of the App, busy and a refusal leave the process running", async (t) => {
  const { store, org, kernel, guests } = fixture(t, { limits: { invokeMs: 60 } });
  const identity = store.identity.authenticate(
    org,
    "https://issuer.test",
    "session",
    store.identity.signIn(org, "https://issuer.test", "ana", "ana@example.test", "member", Date.now() + 60_000),
  );
  assert.ok(identity);
  const workspace = store.createWorkspace(identity, "Mío");
  const bundle = store.uploadBundle(identity, "main.js", [{ path: "main.js", bytes: Uint8Array.of(1) }], workspace.id);
  const app = store.createApp(identity, "Mía", workspace.id, bundle.id, "container");
  const run = (method: string, options = {}) => kernel.runApp(identity, app.id, method, [], options);
  assert.equal(await run("ping"), "ping");
  assert.equal(guests.length, 1, "the process of the App");
  const mine = guests.at(-1) as Guest;
  await assert.rejects(run("fail"), { message: "La app falló." });
  assert.equal(await run("ping"), "ping", "the process answers after the error of the App");
  assert.equal(mine.stops, 0);
  assert.equal(guests.length, 1, "no second process");
  // busy: another invocation holds the App for longer than the invoke limit.
  const holding = run("hold");
  while (mine.held.length < 1) await tick();
  await assert.rejects(run("ping"), AppBusyError);
  assert.equal(mine.stops, 0, "busy does not stop the process");
  mine.held[0]?.release();
  await holding;
  assert.equal(await run("ping"), "ping");
  assert.equal(guests.length, 1);
  // An error that carries the code `timeout` is the App's own: the driver replied in time, so the process stays.
  await assert.rejects(run("app_timeout"), { message: "La app dijo que expiró." });
  assert.equal(mine.stops, 0, "an App error with the code timeout does not stop the process");
  assert.equal(await run("ping"), "ping");
  assert.equal(guests.length, 1);
  // Control: a timeout of the driver stops the process, and the next call starts another.
  await assert.rejects(run("timeout"), { message: "La app no respondió a tiempo." });
  assert.equal(mine.stops, 1);
  assert.equal(await run("ping"), "ping");
  assert.equal(guests.length, 2, "a new process after the timeout");
});

test("init does not run when an App is created, on a reader's cold start, or on an owner's cold or warm view", async (t) => {
  const { store, org, start, invoke, app } = fixture(t);
  assert.equal(store.initPending(org, app.id, app.bundleId), true, "creating the App ran nothing");
  const { process, guest } = await start();
  guest.init = async () => {
    throw new Error("must not run");
  };
  assert.equal(
    await invoke(process.id, "view", { actor: person("user-luz", "reader") }),
    "view",
    "a reader's cold start",
  );
  assert.equal(await invoke(process.id, "view", { readOnly: true }), "view", "an owner's warm view");
  const cold = await start();
  cold.guest.init = guest.init;
  assert.equal(await invoke(cold.process.id, "view", { readOnly: true }), "view", "an owner's cold view");
  assert.equal(guest.inits + cold.guest.inits, 0);
  assert.equal(store.initPending(org, app.id, app.bundleId), true, "the App still waits for its init");
  // Control: the owner's first write-capable invocation runs the pending init.
  let ran = 0;
  guest.init = async () => {
    ran++;
  };
  assert.equal(await invoke(process.id, "toggle"), "toggle");
  assert.equal(ran, 1);
  assert.equal(store.initPending(org, app.id, app.bundleId), false);
});

test("init runs once for each Bundle, before the first owner invocation that may write, and not for a user", async (t) => {
  const { path, store, org, app, workspace, start, invoke, call } = fixture(t);
  const { process, guest } = await start();
  const order: string[] = [];
  const schema = (on: Guest) => async (invocation: string) => {
    order.push("init");
    assert.equal((await call(on, invocation, "put", "schema", 1)).status, "done", "init can write");
  };
  guest.init = schema(guest);
  // A recipient with the level `user` does not run it.
  assert.equal(await invoke(process.id, "toggle", { actor: person("user-luz", "user") }), "toggle");
  assert.equal(guest.inits, 0, "init never runs on a non-owner's behalf");
  assert.equal(await invoke(process.id, "toggle"), "toggle");
  assert.equal(await invoke(process.id, "toggle"), "toggle");
  assert.equal(guest.inits, 1, "once");
  assert.deepEqual(guest.methods, ["toggle", "toggle", "toggle"]);
  // The write of init has the lifecycle actor.
  const writes = store
    .listAudit(org)
    .filter((event) => event.kind === "capability.call" && (event.detail as { method?: string }).method === "put");
  assert.deepEqual(
    writes.map((event) => event.actorId),
    ["kernel"],
  );
  // Another process of the same Bundle does not run it again.
  const other = await start();
  assert.equal(await invoke(other.process.id, "toggle"), "toggle");
  assert.equal(other.guest.inits, 0);
  // A flow runs it for a Bundle that it has not run for.
  const next = store.uploadBundle(org, "main.js", [{ path: "main.js", bytes: Uint8Array.of(2) }], workspace.id);
  using db = new DatabaseSync(path);
  db.prepare("UPDATE app SET bundle_id = ? WHERE org_id = ? AND id = ?").run(next.id, org, app.id);
  const fresh = await start();
  fresh.guest.init = schema(fresh.guest);
  const flow: InvocationActor = { kind: "flow", flowId: "f", version: 1, runId: "r", stepId: "s" };
  assert.equal(await invoke(fresh.process.id, "toggle", { actor: flow }), "toggle");
  assert.equal(fresh.guest.inits, 1, "a new Bundle runs init again, for a flow too");
  assert.deepEqual(order, ["init", "init"]);
});

test("a failed init stays pending, fails the invocation, and runs again before the next one", async (t) => {
  const { store, org, app, start, invoke } = fixture(t);
  const { process, guest } = await start();
  let fail = true;
  guest.init = async () => {
    if (fail) throw new GuestError("app_error", "El esquema no se pudo crear.");
  };
  await assert.rejects(invoke(process.id, "toggle"), { message: "El esquema no se pudo crear." });
  assert.equal(store.initPending(org, app.id, app.bundleId), true);
  assert.deepEqual(guest.methods, [], "the invocation did not run on a missing schema");
  assert.equal(await invoke(process.id, "view", { readOnly: true }), "view", "a view still works");
  assert.equal(guest.inits, 1, "a view does not retry init");
  await assert.rejects(invoke(process.id, "toggle"), { message: "El esquema no se pudo crear." });
  assert.equal(guest.inits, 2, "init runs again before the next invocation");
  fail = false;
  assert.equal(await invoke(process.id, "toggle"), "toggle");
  assert.equal(guest.inits, 3);
  assert.equal(store.initPending(org, app.id, app.bundleId), false);
  assert.equal(await invoke(process.id, "toggle"), "toggle");
  assert.equal(guest.inits, 3);
});

test("init cannot be invoked by name, and the lifecycle run still happens before the first write", async (t) => {
  const { store, org, app, start, invoke, call } = fixture(t);
  const { process, guest } = await start();
  guest.init = async (invocation) => {
    assert.equal((await call(guest, invocation, "put", "schema", 1)).status, "done");
  };
  // The owner, a flow, and a view all get the same refusal, and the App sees no call of `init`.
  const flow: InvocationActor = { kind: "flow", flowId: "f", version: 1, runId: "r", stepId: "s" };
  for (const context of [undefined, { actor: flow }, { readOnly: true }]) {
    await assert.rejects(invoke(process.id, "init", context), {
      message: "El método init está reservado para el kernel.",
    });
  }
  assert.equal(guest.inits, 0, "nothing ran init");
  assert.equal(store.initPending(org, app.id, app.bundleId), true);
  // Control: the lifecycle run happens once, before the first write-capable invocation.
  assert.equal(await invoke(process.id, "toggle"), "toggle");
  assert.equal(guest.inits, 1);
  assert.equal(store.initPending(org, app.id, app.bundleId), false);
  await assert.rejects(invoke(process.id, "init"), { message: "El método init está reservado para el kernel." });
  assert.equal(guest.inits, 1, "a second call by name does not run it again either");
});

const SETUP_NEEDS_AUTO = "La configuración de la app necesita una grant sin aprobación manual.";

test("an init write on a grant with manual approval proposes no action, and init stays pending", async (t) => {
  const { store, org, app, start, invoke, call } = fixture(t, undefined, "manual");
  const { process, guest } = await start();
  const seen: CallResult[] = [];
  // An App that ignores the result of its write, as one that does not check it.
  guest.init = async (invocation) => {
    seen.push(await call(guest, invocation, "put", "schema", 1));
  };
  await assert.rejects(invoke(process.id, "toggle"), { message: SETUP_NEEDS_AUTO });
  assert.deepEqual(seen, [{ status: "error", code: "approval_required", message: SETUP_NEEDS_AUTO }]);
  assert.deepEqual(store.listActions(org), [], "no action was proposed");
  assert.equal(store.initPending(org, app.id, app.bundleId), true, "init did not record");
  assert.deepEqual(guest.methods, [], "the invocation did not run on a missing schema");
});

test("an init write that the kernel refuses as internal keeps init pending, even if the audit recovers before the end", async (t) => {
  const { store, org, app, start, invoke, call } = fixture(t);
  const { process, guest } = await start();
  const seen: CallResult[] = [];
  guest.init = async (invocation) => {
    // The App ignores the result, as one that does not check it.
    seen.push(await call(guest, invocation, "put", "schema", 1));
  };
  const reconcile = store.reconcileAppSqlEffects.bind(store);
  let calls = 0;
  // The audit is down only for the write of `init`: up when the invocation is admitted, and back before the final check.
  store.reconcileAppSqlEffects = (o, a) => (++calls === 2 ? false : reconcile(o, a));
  t.after(() => {
    store.reconcileAppSqlEffects = reconcile;
  });
  await assert.rejects(invoke(process.id, "toggle"), { code: "internal" });
  assert.equal(seen[0]?.status, "error");
  assert.equal(store.initPending(org, app.id, app.bundleId), true, "init did not record");
  assert.deepEqual(guest.methods, [], "the invocation did not run on a missing write of init");
  // Control: once the audit works, the next invocation runs init and records it.
  await invoke(process.id, "toggle");
  assert.equal(store.initPending(org, app.id, app.bundleId), false);
});

test("a read of init that the kernel refuses is the App's to handle, and init still records", async (t) => {
  const { store, org, app, start, invoke, call } = fixture(t);
  const { process, guest } = await start();
  const seen: CallResult[] = [];
  guest.init = async (invocation) => {
    // An optional read that the App handles, then the write that sets the schema.
    seen.push(await call(guest, invocation, "get", "schema"));
    seen.push(await call(guest, invocation, "put", "schema", 1));
  };
  const reconcile = store.reconcileAppSqlEffects.bind(store);
  let calls = 0;
  store.reconcileAppSqlEffects = (o, a) => (++calls === 2 ? false : reconcile(o, a));
  t.after(() => {
    store.reconcileAppSqlEffects = reconcile;
  });
  await invoke(process.id, "toggle");
  assert.equal(seen[0]?.status, "error", "the read was refused");
  assert.equal(seen[1]?.status, "done");
  assert.equal(store.initPending(org, app.id, app.bundleId), false, "init recorded");
});

test("an init write whose grant is revoked while it runs keeps init pending", async (t) => {
  const { store, org, app, grant, start, invoke, call } = fixture(t);
  const { process, guest } = await start();
  guest.init = async (invocation) => {
    await call(guest, invocation, "put", "schema", 1);
  };
  const reconcile = store.reconcileAppSqlEffects.bind(store);
  let calls = 0;
  // While the write of `init` runs, the owner revokes its grant and the kernel cannot finish the write.
  store.reconcileAppSqlEffects = (o, a) => {
    if (++calls !== 2) return reconcile(o, a);
    store.revokeGrant(o, grant.id);
    return false;
  };
  t.after(() => {
    store.reconcileAppSqlEffects = reconcile;
  });
  await assert.rejects(invoke(process.id, "toggle"), { code: "internal" });
  assert.equal(store.initPending(org, app.id, app.bundleId), true, "init did not record");
});

test("a driver timeout takes precedence over a manual approval refusal during init", async (t) => {
  const { store, org, app, start, invoke, call } = fixture(t, undefined, "manual");
  const { process, guest } = await start();
  guest.init = async (invocation) => {
    assert.deepEqual(await call(guest, invocation, "put", "schema", 1), {
      status: "error",
      code: "approval_required",
      message: SETUP_NEEDS_AUTO,
    });
    guest.exit("timeout");
    throw new InvokeTimeout();
  };
  await assert.rejects(invoke(process.id, "toggle"), InvokeTimeoutError);
  assert.equal(store.getProcess(org, process.id)?.exitReason, "timeout");
  assert.equal(store.initPending(org, app.id, app.bundleId), true);
  assert.deepEqual(guest.methods, []);
});

test("an init write on a grant with automatic approval is applied, and init is recorded", async (t) => {
  const { store, org, app, start, invoke, call } = fixture(t);
  const { process, guest } = await start();
  guest.init = async (invocation) => {
    assert.equal((await call(guest, invocation, "put", "schema", 1)).status, "done");
  };
  assert.equal(await invoke(process.id, "toggle"), "toggle");
  assert.equal(store.initPending(org, app.id, app.bundleId), false);
});

test("an error that only looks like a missing init does not record it", async (t) => {
  const { store, org, app, start, invoke } = fixture(t);
  const { process, guest } = await start();
  // The App has an `init`, and a call of it fails with the code that the shim gives a missing method.
  guest.init = async () => {
    throw new GuestError("unknown_method", "Método desconocido.");
  };
  await assert.rejects(invoke(process.id, "toggle"), { message: "Método desconocido." });
  assert.equal(store.initPending(org, app.id, app.bundleId), true);
  guest.init = undefined;
  assert.equal(await invoke(process.id, "toggle"), "toggle");
  assert.equal(store.initPending(org, app.id, app.bundleId), false, "an absent init records setup");
});

test("a crash between the commit of init and its record makes init run again", async (t) => {
  const { store, org, app, start, invoke, call } = fixture(t);
  const first = await start();
  first.guest.init = async (invocation) => {
    assert.equal((await call(first.guest, invocation, "put", "schema", 1)).status, "done");
    first.guest.exit("exited");
    throw new GuestError("process_exited", "El proceso terminó.");
  };
  await assert.rejects(invoke(first.process.id, "toggle"), { message: "El proceso terminó." });
  assert.equal(store.initPending(org, app.id, app.bundleId), true, "the write committed, and nothing was recorded");
  await tick();
  const second = await start();
  let writes = 0;
  second.guest.init = async (invocation) => {
    writes++;
    // Idempotent: the same put again.
    assert.equal((await call(second.guest, invocation, "put", "schema", 1)).status, "done");
  };
  assert.equal(await invoke(second.process.id, "toggle"), "toggle");
  assert.equal(writes, 1, "init ran again on the next process");
  assert.equal(store.initPending(org, app.id, app.bundleId), false);
});

test("a person revoked while queued gets the denial of the decision, and a person who is not gets to run", async (t) => {
  const { start, invoke, parked } = fixture(t);
  const { process, guest } = await start();
  const holding = invoke(process.id, "hold");
  const writer = await parked(guest, 1);
  const luz = person("user-luz", "user");
  const allowed: AccessDecision = { status: "allowed", level: "user" };
  const revoked: AccessDecision = { status: "denied", code: "access_revoked", message: "Ya no tienes acceso." };
  let decision: AccessDecision = allowed;
  const queued = invoke(process.id, "toggle", { actor: luz, access: () => decision });
  const control = invoke(process.id, "toggle", { actor: person("user-ana", "user"), access: () => allowed });
  decision = revoked;
  writer.release();
  await holding;
  await assert.rejects(queued, (error: unknown) => {
    assert.ok(error instanceof AccessDeniedError);
    assert.equal(error.code, "access_revoked");
    assert.equal(error.message, "Ya no tienes acceso.");
    return true;
  });
  assert.equal(await control, "toggle");
  assert.deepEqual(guest.methods, ["hold", "toggle"], "the revoked invocation never reached the App");
});

test("an invocation keeps the first denial after access is restored", async (t) => {
  const { start, invoke, parked, call } = fixture(t);
  const { process, guest } = await start();
  let decision: AccessDecision = { status: "allowed", level: "user" };
  const running = invoke(process.id, "hold", { actor: person("user-luz", "user"), access: () => decision });
  const live = await parked(guest, 1);
  assert.deepEqual(await call(guest, live.invocation, "put", "a", 1), { status: "done", value: null });
  decision = { status: "denied", code: "access_revoked", message: "Ya no tienes acceso." };
  assert.deepEqual(await call(guest, live.invocation, "put", "b", 2), {
    status: "error",
    code: "access_revoked",
    message: "Ya no tienes acceso.",
  });
  decision = { status: "allowed", level: "user" };
  const afterRestore = await call(guest, live.invocation, "put", "b", 2);
  assert.deepEqual(await call(guest, live.invocation, "get", "a"), { status: "done", value: 1 }, "reads are not asked");
  live.release();
  // The route's own denial is the answer, even if the App swallowed the refusal of the write.
  await assert.rejects(running, (error: unknown) => {
    assert.ok(error instanceof AccessDeniedError);
    assert.equal(error.code, "access_revoked");
    return true;
  });
  assert.deepEqual(afterRestore, {
    status: "error",
    code: "access_revoked",
    message: "Ya no tienes acceso.",
  });
});

test("an invocation stays read-only after its caller regains write access", async (t) => {
  const { start, invoke, parked, call } = fixture(t);
  const { process, guest } = await start();
  let decision: AccessDecision = { status: "allowed", level: "user" };
  const running = invoke(process.id, "hold", { actor: person("user-luz", "user"), access: () => decision });
  const live = await parked(guest, 1);
  const put = (key: string) => call(guest, live.invocation, "put", key, 1);
  assert.deepEqual(await put("before"), { status: "done", value: null });
  decision = { status: "allowed", level: "reader" };
  assert.deepEqual(await put("during"), readOnlyRefusal);
  decision = { status: "allowed", level: "user" };
  const afterRestore = await put("after");
  live.release();
  assert.equal(await running, "hold");
  assert.deepEqual(afterRestore, readOnlyRefusal);
});

test("an invocation that is queued as a reader stays one when the decision later says owner", async (t) => {
  const { start, invoke, parked, call } = fixture(t);
  const { process, guest } = await start();
  const holding = invoke(process.id, "hold", { actor: person("user-ana", "user") });
  const writer = await parked(guest, 1);
  const queued = invoke(process.id, "hold", {
    actor: person("user-luz", "reader"),
    access: () => ({ status: "allowed", level: "owner" }),
  });
  writer.release();
  await holding;
  const reader = await parked(guest, 2);
  assert.equal((await call(guest, reader.invocation, "put", "a", 1)).status, "error", "still read-only");
  reader.release();
  assert.equal(await queued, "hold");
  assert.equal(guest.inits, 0, "init did not run for it");
});

test("a person whose level dropped to user while queued does not run init, and one who is still owner does", async (t) => {
  const { start, invoke, parked } = fixture(t);
  const { process, guest } = await start();
  const holding = invoke(process.id, "hold", { actor: person("user-ana", "user") });
  const writer = await parked(guest, 1);
  // The actor was the owner when it queued, and the decision of the route says `user` when it starts.
  const queued = invoke(process.id, "toggle", { access: () => ({ status: "allowed", level: "user" }) });
  writer.release();
  await holding;
  assert.equal(await queued, "toggle");
  assert.equal(guest.inits, 0, "the refreshed level does not run init");
  // Control: the same invoke with a decision of owner runs it.
  assert.equal(await invoke(process.id, "toggle", { access: () => ({ status: "allowed", level: "owner" }) }), "toggle");
  assert.equal(guest.inits, 1);
});

test("the actor of an invoke with no context is the person who holds the scope", async (t) => {
  const { store, org, start, invoke, parked, call } = fixture(t);
  const { process, guest } = await start();
  const running = invoke(process.id, "hold");
  const live = await parked(guest, 1);
  await call(guest, live.invocation, "put", "a", 1);
  live.release();
  await running;
  const puts = store.listAudit(org).filter((event) => (event.detail as { method?: string } | null)?.method === "put");
  assert.equal(puts.length, 1);
  assert.deepEqual((puts[0]?.detail as { actor: unknown } | undefined)?.actor, LOCAL_OWNER);
});
