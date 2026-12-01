import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import type { ExitReason, GuestCalls, JsonValue, RuntimeDriver } from "@ag-os/protocol";
import { GuestMethodNotFound, StoreInputError } from "@ag-os/protocol";
import { effectiveRequirements, mcpSource, recordRequirements } from "./data-requirements.ts";
import { type FlowRunner, HISTORY_MS, markFlowEffect } from "./flows.ts";
import type { FlowAttempt } from "./kernel.ts";
import { Kernel } from "./kernel.ts";
import { Store } from "./store.ts";

const chain = (read: string, add: string, extra?: { id: string; appId: string }) => ({
  version: 1,
  nodes: [
    { id: "start", kind: "trigger.manual" },
    {
      id: "read",
      kind: "app.invoke",
      appId: read,
      method: "list",
      arguments: [{ constant: "all" }, { source: "input", pointer: "/item" }],
    },
    {
      id: "add",
      kind: "app.invoke",
      appId: add,
      method: "add",
      arguments: [{ source: "node", node: "read", pointer: "/args/1" }],
    },
    ...(extra
      ? [
          {
            id: extra.id,
            kind: "app.invoke",
            appId: extra.appId,
            method: "tail",
            arguments: [] as { constant: string }[],
          },
        ]
      : []),
  ],
  edges: [
    { from: "start", to: "read" },
    { from: "read", to: "add" },
    ...(extra ? [{ from: "add", to: extra.id }] : []),
  ],
});

const done = (value: JsonValue, invocationId: string): FlowAttempt => ({
  status: "done",
  value,
  unknownWrite: false,
  invocationId,
});

function fixture(t: TestContext, now = () => Date.now()) {
  const dir = mkdtempSync(join(homedir(), ".agos-flow-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "control.sqlite");
  const store = new Store(path, { clock: now, freeDiskFraction: () => 1 });
  const db = new DatabaseSync(path);
  t.after(async () => {
    db.close();
    await store.close();
  });
  const org = store.createOrg();
  const workspace = store.createWorkspace(org, "Taller");
  const otherWorkspace = store.createWorkspace(org, "Otro");
  const bundle = store.uploadBundle(org, "main.js", [{ path: "main.js", bytes: Uint8Array.of(1) }]);
  const app = (name: string, workspaceId = workspace.id) => {
    const created = store.createApp(org, name, workspaceId, bundle.id, "container");
    const resource = store.createResource(org, workspaceId, "kv");
    store.createGrant(org, created.id, resource.id, "NOTES", ["get", "put"]);
    return created;
  };
  const calls: { appId: string; method: string; args: JsonValue[] }[] = [];
  const scripted: FlowRunner = async (_scope, appId, method, args, _actor, onInvocation) => {
    const invocationId = `inv-${calls.length + 1}`;
    onInvocation(invocationId);
    calls.push({ appId, method, args });
    return done({ method, args }, invocationId);
  };
  store.flows.bind(scripted);
  const token = store.identity.signIn(
    org,
    "https://issuer.example",
    "member",
    "member@example.test",
    "member",
    Date.now() + 60_000,
  );
  const member = store.identity.authenticate(org, "https://issuer.example", "session", token);
  assert.ok(member);
  return { store, db, org, workspace, otherWorkspace, app, calls, member, path };
}

test("the owner runs a flow by hand and reads each step, and a non-owner cannot", async (t) => {
  const { store, org, workspace, app, calls, member } = fixture(t);
  const source = app("Fuente");
  const list = app("Lista");
  const spec = chain(source.id, list.id);
  assert.throws(() => store.flows.create(member, workspace.id, "Cadena", spec), StoreInputError);
  const flow = store.flows.create(org, workspace.id, "Cadena", spec);
  assert.equal(flow.enabled, false);
  await store.flows.enable(org, flow.id);
  await assert.rejects(store.flows.run(member, flow.id, { item: "cajas" }), /no está disponible/);
  const run = await store.flows.run(org, flow.id, { item: "cajas" });
  assert.equal(run.state, "done");
  assert.deepEqual(
    run.steps.map((step) => step.state),
    ["done", "done", "done"],
  );
  assert.deepEqual(calls, [
    { appId: source.id, method: "list", args: ["all", "cajas"] },
    { appId: list.id, method: "add", args: ["cajas"] },
  ]);
  assert.deepEqual(run.steps[2]?.output, { method: "add", args: ["cajas"] });
  assert.deepEqual(run.steps[1]?.attempts, ["inv-1"]);
  assert.deepEqual(run.steps[2]?.attempts, ["inv-2"]);
  const shown = store.flows.show(org, run.id);
  assert.equal(shown.steps[2]?.output && (shown.steps[2].output as { args: string[] }).args[0], "cajas");
  const audit = store.listAudit(org).filter((event) => event.kind.startsWith("flow."));
  assert.ok(audit.some((event) => event.kind === "flow.run"));
  assert.equal(JSON.stringify(audit).includes("cajas"), false, "the audit log has no step output");
});

test("an App of another workspace is refused, and the same request with an App of this workspace succeeds", async (t) => {
  const { store, org, workspace, otherWorkspace, app } = fixture(t);
  const foreign = app("Ajena", otherWorkspace.id);
  const local = app("Propia");
  const foreignSpec = chain(foreign.id, local.id);
  assert.throws(() => store.flows.create(org, workspace.id, "Cruce", foreignSpec), /no pertenece a este workspace/);
  const flow = store.flows.create(org, workspace.id, "Propia", chain(local.id, local.id));
  await store.flows.enable(org, flow.id);
  const run = await store.flows.run(org, flow.id, { item: "cajas" });
  assert.equal(run.state, "done");
});

test("a disabled flow is refused, and enabling it lets the same run succeed", async (t) => {
  const { store, org, workspace, app } = fixture(t);
  const local = app("Lista");
  const flow = store.flows.create(org, workspace.id, "Manual", chain(local.id, local.id));
  await assert.rejects(store.flows.run(org, flow.id, { item: "cajas" }), /deshabilitado/);
  await store.flows.enable(org, flow.id);
  assert.equal((await store.flows.run(org, flow.id, { item: "cajas" })).state, "done");
});

test("a failed step leaves the rest of the run unrun", async (t) => {
  const { store, org, workspace, app, calls } = fixture(t);
  const first = app("Una");
  const second = app("Otra");
  const third = app("Tercera");
  store.flows.bind(async (_scope, appId, method, args, _actor, onInvocation) => {
    onInvocation("id");
    calls.push({ appId, method, args });
    if (method === "add")
      return { status: "failed", message: "La app rechazó el paso.", unknownWrite: false, invocationId: "id" };
    return done({ method, args }, "id");
  });
  const flow = store.flows.create(
    org,
    workspace.id,
    "Corta",
    chain(first.id, second.id, { id: "tail", appId: third.id }),
  );
  await store.flows.enable(org, flow.id);
  const run = await store.flows.run(org, flow.id, { item: "cajas" });
  assert.equal(run.state, "failed");
  assert.equal(run.steps.find((step) => step.nodeId === "tail")?.state, "ready");
  assert.deepEqual(
    calls.map((call) => call.method),
    ["list", "add"],
  );
});

test("a missing argument fails the step and does not invoke it", async (t) => {
  const { store, org, workspace, app, calls } = fixture(t);
  const local = app("Lista");
  store.flows.bind(async (_scope, appId, method, args, _actor, onInvocation) => {
    onInvocation("id");
    calls.push({ appId, method, args });
    return done(null, "id");
  });
  const spec = chain(local.id, local.id);
  const add = spec.nodes[2];
  if (add?.kind === "app.invoke") add.arguments = [{ source: "node", node: "read", pointer: "/missing" }];
  const flow = store.flows.create(org, workspace.id, "Hueco", spec);
  await store.flows.enable(org, flow.id);
  const run = await store.flows.run(org, flow.id, { item: "cajas" });
  assert.equal(run.steps.find((step) => step.nodeId === "add")?.state, "failed");
  assert.deepEqual(
    calls.map((call) => call.method),
    ["list"],
  );
});

test("silence with an effect marker is unknown, and silence without one fails", async (t) => {
  const { store, db, org, workspace, app } = fixture(t);
  const local = app("Lista");
  const flow = store.flows.create(org, workspace.id, "Silencio", chain(local.id, local.id));
  await store.flows.enable(org, flow.id);
  store.flows.bind(async (_scope, _appId, method, args, actor, onInvocation) => {
    onInvocation("id");
    if (method === "add" && actor.kind === "flow") {
      markFlowEffect(db, org, actor.stepId);
      return { status: "silent", unknownWrite: false, invocationId: "id" };
    }
    return done({ method, args }, "id");
  });
  const marked = await store.flows.run(org, flow.id, { item: "cajas" });
  assert.equal(marked.steps.find((step) => step.nodeId === "add")?.state, "unknown");
  assert.equal(marked.state, "blocked");

  store.flows.bind(async (_scope, _appId, _method, _args, _actor, onInvocation) => {
    onInvocation("id");
    return { status: "silent", unknownWrite: false, invocationId: "id" };
  });
  const plain = await store.flows.run(org, flow.id, { item: "cajas" });
  assert.equal(plain.steps.find((step) => step.nodeId === "read")?.state, "failed");
  assert.equal(plain.state, "failed");
});

test("an answer after an unknown write is unknown, even when the App returns the error code", async (t) => {
  const { store, org, workspace, app } = fixture(t);
  const local = app("Lista");
  const flow = store.flows.create(org, workspace.id, "Duda", chain(local.id, local.id));
  await store.flows.enable(org, flow.id);
  store.flows.bind(async (_scope, _appId, method, _args, _actor, onInvocation) => {
    onInvocation("id");
    if (method === "add")
      return { status: "done", value: { ok: true, code: "sql_timeout" }, unknownWrite: true, invocationId: "id" };
    return done({ code: "sql_timeout", args: ["all", "cajas"] }, "id");
  });
  const run = await store.flows.run(org, flow.id, { item: "cajas" });
  assert.equal(
    run.steps.find((step) => step.nodeId === "read")?.state,
    "done",
    "control: the guest's code is not the kernel record",
  );
  assert.deepEqual(run.steps.find((step) => step.nodeId === "read")?.output, {
    code: "sql_timeout",
    args: ["all", "cajas"],
  });
  assert.equal(run.steps.find((step) => step.nodeId === "add")?.state, "unknown");
});

test("an unknown step waits for the owner, who can retry it or drop it", async (t) => {
  const { store, org, workspace, app, calls } = fixture(t);
  const local = app("Lista");
  let unknown = true;
  store.flows.bind(async (_scope, appId, method, args, _actor, onInvocation) => {
    onInvocation(`id-${calls.length}`);
    calls.push({ appId, method, args });
    if (unknown && method === "add")
      return { status: "done", value: { ok: true }, unknownWrite: true, invocationId: "id" };
    return done({ method, args }, "id");
  });
  const flow = store.flows.create(org, workspace.id, "Espera", chain(local.id, local.id));
  await store.flows.enable(org, flow.id);
  const waiting = await store.flows.run(org, flow.id, { item: "cajas" });
  assert.equal(waiting.state, "blocked");
  const before = calls.length;
  await store.flows.pump();
  assert.equal(calls.length, before, "an unknown step is not run again");
  const dropped = store.flows.create(org, workspace.id, "Suelta", chain(local.id, local.id));
  await store.flows.enable(org, dropped.id);
  const blocked = await store.flows.run(org, dropped.id, { item: "cajas" });
  const afterDrop = store.flows.drop(org, blocked.id);
  assert.equal(afterDrop.state, "failed");
  unknown = false;
  const retried = await store.flows.retry(org, waiting.id);
  assert.equal(retried.state, "done");
  assert.ok(store.listAudit(org).some((event) => event.kind === "flow.retry"));
  assert.ok(store.listAudit(org).some((event) => event.kind === "flow.drop"));
});

test("a busy step runs again after its backoff, and stays failed after the 8 second one", async (t) => {
  let now = 1_000_000;
  const { store, org, workspace, app, calls } = fixture(t, () => now);
  const local = app("Lista");
  let busy = true;
  store.flows.bind(async (_scope, appId, method, args, _actor, onInvocation) => {
    onInvocation(`b-${calls.length}`);
    calls.push({ appId, method, args });
    if (busy && method === "add") return { status: "busy" };
    return done({ method, args }, "ok");
  });
  const flow = store.flows.create(org, workspace.id, "Ocupada", chain(local.id, local.id));
  await store.flows.enable(org, flow.id);
  const parked = await store.flows.run(org, flow.id, { item: "cajas" });
  assert.equal(parked.steps.find((step) => step.nodeId === "add")?.state, "ready");
  const before = calls.length;
  await store.flows.pump();
  assert.equal(calls.length, before, "the step waits out its backoff");
  now += 1000;
  busy = false;
  await store.flows.pump();
  assert.equal(store.flows.show(org, parked.id).state, "done");

  busy = true;
  calls.length = 0;
  const stubborn = await store.flows.run(org, flow.id, { item: "cajas" });
  for (const delay of [1000, 2000, 4000, 8000]) {
    now += delay;
    await store.flows.pump();
  }
  assert.equal(store.flows.show(org, stubborn.id).state, "failed");
  assert.equal(
    store.flows.show(org, stubborn.id).steps.find((step) => step.nodeId === "add")?.error,
    "La app siguió ocupada.",
  );
});

test("disabling a flow admits no next step, and the owner can drop the paused run", async (t) => {
  const { store, org, workspace, app, calls } = fixture(t);
  const local = app("Lista");
  store.flows.bind(async (_scope, appId, method, args, _actor, onInvocation) => {
    onInvocation("id");
    calls.push({ appId, method, args });
    if (calls.length === 1) store.flows.disable(org, flow.id);
    return done({ method, args }, "id");
  });
  const flow = store.flows.create(org, workspace.id, "Pausa", chain(local.id, local.id));
  await store.flows.enable(org, flow.id);
  const paused = await store.flows.run(org, flow.id, { item: "cajas" });
  assert.equal(paused.state, "paused");
  assert.equal(paused.steps.find((step) => step.nodeId === "add")?.state, "ready");
  assert.deepEqual(
    calls.map((call) => call.method),
    ["list"],
  );
  const dropped = store.flows.drop(org, paused.id);
  assert.equal(dropped.state, "failed");
  assert.equal(dropped.steps.find((step) => step.nodeId === "add")?.state, "failed");
});

test("enabling a flow again resumes a paused run when a slot is free", async (t) => {
  const { store, org, workspace, app, calls } = fixture(t);
  const local = app("Lista");
  let hold = true;
  store.flows.bind(async (_scope, appId, method, args, _actor, onInvocation) => {
    onInvocation("id");
    calls.push({ appId, method, args });
    if (hold && calls.length === 1) store.flows.disable(org, flow.id);
    return done({ method, args }, "id");
  });
  const flow = store.flows.create(org, workspace.id, "Sigue", chain(local.id, local.id));
  await store.flows.enable(org, flow.id);
  const paused = await store.flows.run(org, flow.id, { item: "cajas" });
  assert.equal(paused.state, "paused");
  hold = false;
  await store.flows.enable(org, flow.id);
  assert.equal(store.flows.show(org, paused.id).state, "done");
  assert.deepEqual(
    calls.map((call) => call.method),
    ["list", "add"],
  );
});

test("the eleventh run in flight is flow_busy, and the tenth succeeds", async (t) => {
  const { store, org, workspace, app } = fixture(t);
  const local = app("Lista");
  store.flows.bind(async (_scope, _appId, method, _args, _actor, onInvocation) => {
    onInvocation("id");
    if (method === "add") return { status: "busy" };
    return done({ args: ["all", "cajas"] }, "id");
  });
  const flow = store.flows.create(org, workspace.id, "Tope", chain(local.id, local.id));
  await store.flows.enable(org, flow.id);
  const started = [];
  for (let i = 0; i < 10; i += 1) started.push(await store.flows.run(org, flow.id, { item: "cajas" }));
  assert.equal(started[9]?.state, "active");
  await assert.rejects(store.flows.run(org, flow.id, { item: "cajas" }), /flow_busy/);
});

test("a paused run does not count as in flight, and the waiting bound refuses a new run without blocking a pause", async (t) => {
  const now = 1_000_000;
  const { store, org, workspace, app } = fixture(t, () => now);
  const local = app("Lista");
  store.flows.bind(async (_scope, _appId, method, _args, _actor, onInvocation) => {
    onInvocation("id");
    if (method === "add") return { status: "busy" };
    return done({ args: ["all", "cajas"] }, "id");
  });
  const parked = store.flows.create(org, workspace.id, "Estaciona", chain(local.id, local.id));
  await store.flows.enable(org, parked.id);
  const active = await store.flows.run(org, parked.id, { item: "cajas" });
  assert.equal(active.state, "active");
  store.flows.bind(async (_scope, _appId, _method, _args, _actor, onInvocation) => {
    onInvocation("id");
    return { status: "done", value: null, unknownWrite: true, invocationId: "id" };
  });
  const blocked = store.flows.create(org, workspace.id, "Bloquea", chain(local.id, local.id));
  await store.flows.enable(org, blocked.id);
  for (let i = 0; i < 100; i += 1) await store.flows.run(org, blocked.id, { item: "cajas" });
  await assert.rejects(store.flows.run(org, blocked.id, { item: "cajas" }), /flow_busy/);
  store.flows.disable(org, parked.id);
  assert.equal(store.flows.show(org, active.id).state, "paused");
});

test("a step output over 1 MiB fails the step, and a smaller one is kept for 30 days", async (t) => {
  let now = 10_000_000;
  const { store, org, workspace, app } = fixture(t, () => now);
  const local = app("Lista");
  store.flows.bind(async (_scope, _appId, method, _args, _actor, onInvocation) => {
    onInvocation("id");
    if (method === "add") return done("a".repeat(1024 * 1024), "id");
    return done("ok", "id");
  });
  const flow = store.flows.create(org, workspace.id, "Grande", chain(local.id, local.id));
  await store.flows.enable(org, flow.id);
  const huge = await store.flows.run(org, flow.id, { item: "cajas" });
  assert.equal(huge.steps.find((step) => step.nodeId === "add")?.state, "failed");
  assert.equal(huge.steps.find((step) => step.nodeId === "add")?.output, null);
  assert.equal(huge.steps.find((step) => step.nodeId === "read")?.output, "ok");
  store.flows.bind(async (_scope, _appId, _method, _args, _actor, onInvocation) => {
    onInvocation("id");
    return done("ok", "id");
  });
  const kept = await store.flows.run(org, flow.id, { item: "cajas" });
  now += HISTORY_MS + 1;
  const only = store.flows.create(org, workspace.id, "Disparo", {
    version: 1,
    nodes: [{ id: "start", kind: "trigger.manual" }],
    edges: [],
  });
  await store.flows.enable(org, only.id);
  const fresh = await store.flows.run(org, only.id, null);
  assert.equal(
    store.flows.runs(org, flow.id).some((run) => run.id === kept.id),
    false,
  );
  assert.equal(
    store.flows.runs(org, only.id).some((run) => run.id === fresh.id),
    true,
  );
});

test("enabling a version links an earlier App to a later one and not back", async (t) => {
  const { store, db, org, workspace, app } = fixture(t);
  const upstream = app("Arriba");
  const downstream = app("Abajo");
  const north = mcpSource({
    sourceId: "north",
    sourceKey: "north-key",
    credentialRef: "AGOS_MCP_CREDENTIAL_NORTH",
    label: "Norte",
  });
  const south = mcpSource({
    sourceId: "south",
    sourceKey: "south-key",
    credentialRef: "AGOS_MCP_CREDENTIAL_SOUTH",
    label: "Sur",
  });
  recordRequirements(db, org, { kind: "app", id: upstream.id }, [north]);
  recordRequirements(db, org, { kind: "app", id: downstream.id }, [south]);
  const flow = store.flows.create(org, workspace.id, "Enlace", chain(upstream.id, downstream.id));
  await store.flows.enable(org, flow.id);
  assert.deepEqual(effectiveRequirements(db, org, downstream.id), [south, north]);
  assert.deepEqual(effectiveRequirements(db, org, upstream.id), [north]);
  assert.equal(db.prepare("SELECT count(*) AS n FROM data_requirement WHERE subject_id = ?").get(downstream.id)?.n, 1);
});

test("recovery of a marked step does not invoke it again after the audit is pruned", async (t) => {
  const dir = mkdtempSync(join(homedir(), ".agos-flow-crash-"));
  const path = join(dir, "control.sqlite");
  const store = new Store(path, { freeDiskFraction: () => 1 });
  const db = new DatabaseSync(path);
  const kernelHolder: { kernel?: Kernel } = {};
  t.after(async () => {
    await kernelHolder.kernel?.shutdown();
    db.close();
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const org = store.createOrg();
  const workspace = store.createWorkspace(org, "Taller");
  const bundle = store.uploadBundle(org, "main.js", [{ path: "main.js", bytes: Uint8Array.of(1) }]);
  const created = store.createApp(org, "Notas", workspace.id, bundle.id, "container");
  const resource = store.createResource(org, workspace.id, "kv");
  store.createGrant(org, created.id, resource.id, "NOTES", ["get", "put"]);
  const calls: string[] = [];
  const spawned: { calls: GuestCalls }[] = [];
  const driver: RuntimeDriver = {
    runtime: "container",
    async spawn(spec, guest) {
      void spec;
      let exit: (reason: ExitReason) => void = () => {};
      const exited = new Promise<ExitReason>((resolve) => {
        exit = resolve;
      });
      spawned.push({ calls: guest });
      return {
        exited,
        invoke: async (invocation, method, args) => {
          if (method === "init") throw new GuestMethodNotFound();
          calls.push(method);
          const guestCalls = spawned.at(-1)?.calls;
          assert.ok(guestCalls);
          const during = db
            .prepare("SELECT state, effect_marker AS marker FROM flow_step WHERE node_id = 'write'")
            .get() as { state: string; marker: number } | undefined;
          const result = await guestCalls.call(invocation, "NOTES", "put", args);
          assert.equal(during?.state, "started", "the step is started before the call settles");
          return result.status === "done" ? result.value : null;
        },
        stop: async () => exit("stopped"),
      };
    },
    shutdown: async () => {},
  };
  const kernel = new Kernel(store, { container: () => driver });
  kernelHolder.kernel = kernel;
  store.flows.bind((scope, appId, method, args, actor, onInvocation) =>
    kernel.runForFlow(scope, appId, method, args, actor, onInvocation),
  );
  const spec = {
    version: 1,
    nodes: [
      { id: "start", kind: "trigger.manual" },
      {
        id: "write",
        kind: "app.invoke",
        appId: created.id,
        method: "put",
        arguments: [{ constant: "k" }, { constant: "hola" }],
      },
    ],
    edges: [{ from: "start", to: "write" }],
  };
  const flow = store.flows.create(org, workspace.id, "Choque", spec);
  await store.flows.enable(org, flow.id);
  const run = await store.flows.run(org, flow.id, null);
  assert.equal(run.state, "done");
  assert.deepEqual(calls, ["put"]);
  assert.equal(db.prepare("SELECT effect_marker AS marker FROM flow_step WHERE node_id = 'write'").get()?.marker, 1);
  db.prepare("DELETE FROM audit_event WHERE kind IN ('capability.call', 'capability.effect.start')").run();
  db.prepare("UPDATE flow_step SET state = 'started' WHERE node_id = 'write'").run();
  db.prepare("UPDATE flow_run SET state = 'active' WHERE id = ?").run(run.id);
  store.flows.recover();
  assert.equal(store.flows.show(org, run.id).steps.find((step) => step.nodeId === "write")?.state, "unknown");
  await store.flows.pump();
  assert.deepEqual(calls, ["put"], "recovery does not invoke a step again after its write");

  db.prepare(
    "UPDATE flow_step SET state = 'started', effect_marker = 0, restart_retried = 0 WHERE node_id = 'write'",
  ).run();
  db.prepare("UPDATE flow_run SET state = 'active' WHERE id = ?").run(run.id);
  store.flows.recover();
  const once = store.flows.show(org, run.id).steps.find((step) => step.nodeId === "write");
  assert.equal(once?.state, "ready");
  db.prepare("UPDATE flow_step SET state = 'started' WHERE node_id = 'write'").run();
  db.prepare("UPDATE flow_run SET state = 'active' WHERE id = ?").run(run.id);
  store.flows.recover();
  assert.equal(store.flows.show(org, run.id).steps.find((step) => step.nodeId === "write")?.state, "unknown");
  await store.flows.pump();
  assert.deepEqual(calls, ["put"]);
});
