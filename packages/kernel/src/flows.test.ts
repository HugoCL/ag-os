import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import type { ExitReason, FlowRunView, GuestCalls, JsonValue, RuntimeDriver } from "@ag-os/protocol";
import { DriverInterrupted, GuestError, GuestMethodNotFound, InvokeTimeout, StoreInputError } from "@ag-os/protocol";
import { Audit } from "./audit.ts";
import { effectiveRequirements, mcpSource, recordRequirements } from "./data-requirements.ts";
import {
  BUSY_BACKOFF_MS,
  type FlowRunner,
  HISTORY_MS,
  MAX_IN_FLIGHT,
  MAX_OUTPUT_BYTES,
  markFlowEffect,
  SAVE_BACKOFF_MS,
  type StepState,
  transition,
} from "./flows.ts";
import type { FlowAttempt } from "./kernel.ts";
import { Kernel } from "./kernel.ts";
import { gateKey, Store } from "./store.ts";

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

function fixture(t: TestContext, now = () => Date.now(), options?: { timers?: boolean }) {
  const dir = mkdtempSync(join(homedir(), ".agos-flow-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "control.sqlite");
  const store = new Store(path, {
    freeDiskFraction: () => 1,
    ...(options?.timers ? {} : { clock: now }),
  });
  const db = new DatabaseSync(path);
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await store.close();
  };
  t.after(async () => {
    db.close();
    await stop();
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
  return { store, db, org, workspace, otherWorkspace, app, calls, member, path, stop };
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
  const spec = {
    version: 1,
    nodes: [
      { id: "start", kind: "trigger.manual" },
      {
        id: "read",
        kind: "app.invoke",
        appId: local.id,
        method: "list",
        arguments: [{ constant: "all" }, { source: "input", pointer: "/item" }],
      },
      {
        id: "add",
        kind: "app.invoke",
        appId: local.id,
        method: "add",
        arguments: [{ source: "node", node: "read", pointer: "/args/1" }],
      },
      {
        id: "tail",
        kind: "app.invoke",
        appId: local.id,
        method: "tail",
        arguments: [{ source: "node", node: "add", pointer: "/args/0" }],
      },
    ],
    edges: [
      { from: "start", to: "read" },
      { from: "read", to: "add" },
      { from: "add", to: "tail" },
    ],
  };
  const flow = store.flows.create(org, workspace.id, "Ocupada", spec);
  await store.flows.enable(org, flow.id);
  const parked = await store.flows.run(org, flow.id, { item: "cajas" });
  assert.equal(parked.steps.find((step) => step.nodeId === "add")?.state, "ready");
  assert.equal(parked.steps.find((step) => step.nodeId === "tail")?.state, "ready");
  const before = calls.length;
  await store.flows.pump();
  assert.equal(calls.length, before, "the step waits out its backoff");
  assert.deepEqual(
    calls.map((call) => call.method),
    ["list", "add"],
    "a successor does not run while its predecessor backs off",
  );
  now += 1000;
  busy = false;
  await store.flows.pump();
  const finished = store.flows.show(org, parked.id);
  assert.equal(finished.state, "done");
  assert.deepEqual(calls.at(-1), { appId: local.id, method: "tail", args: ["cajas"] });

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
  assert.equal(calls.filter((call) => call.method === "tail").length, 0);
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
  // The one run still in flight counts, so 99 blocked runs fill the bound of 100.
  for (let i = 0; i < 99; i += 1) await store.flows.run(org, blocked.id, { item: "cajas" });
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

test("a slow run does not delay another run's step or the reply of flow run", { timeout: 3_000 }, async (t) => {
  const { store, org, workspace, app, calls } = fixture(t);
  const local = app("Lista");
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = false;
  store.flows.bind(async (_scope, appId, method, args, _actor, onInvocation) => {
    onInvocation(`s-${calls.length}`);
    calls.push({ appId, method, args });
    if (!held && method === "list") {
      held = true;
      await gate;
    }
    return done({ method, args }, "ok");
  });
  const flow = store.flows.create(org, workspace.id, "Paralelo", chain(local.id, local.id));
  await store.flows.enable(org, flow.id);
  const slow = store.flows.run(org, flow.id, { item: "lenta" });
  while (!held) await new Promise((resolve) => setImmediate(resolve));
  const started = Date.now();
  const fast = await store.flows.run(org, flow.id, { item: "rapida" });
  const elapsed = Date.now() - started;
  assert.equal(fast.state, "done");
  assert.ok(elapsed < 1_000, `the reply waited ${elapsed}ms`);
  assert.ok(calls.some((call) => call.method === "add" && call.args[0] === "rapida"));
  assert.equal(calls.filter((call) => call.method === "add" && call.args[0] === "lenta").length, 0);
  release();
  assert.equal((await slow).state, "done");
});

test("a manual run refuses an input over 1 MiB, and a smaller input is kept", async (t) => {
  const { store, org, workspace } = fixture(t);
  const flow = store.flows.create(org, workspace.id, "Entrada", {
    version: 1,
    nodes: [{ id: "start", kind: "trigger.manual" }],
    edges: [],
  });
  await store.flows.enable(org, flow.id);
  await assert.rejects(store.flows.run(org, flow.id, "a".repeat(MAX_OUTPUT_BYTES)), /1 MiB/);
  assert.equal(store.flows.runs(org, flow.id).length, 0);
  const under = "a".repeat(32);
  const run = await store.flows.run(org, flow.id, under);
  assert.equal(run.state, "done");
  assert.equal(run.steps[0]?.output, under);
});

test("a driver exit after a kv write is unknown, and an exit with no write fails", async (t) => {
  const { store, db, org, workspace, app } = fixture(t);
  const local = app("Notas");
  const calls: string[] = [];
  const driver: RuntimeDriver = {
    runtime: "container",
    async spawn(_spec, guest) {
      return {
        exited: new Promise<ExitReason>(() => {}),
        invoke: async (invocation, method, args) => {
          if (method === "init") throw new GuestMethodNotFound();
          calls.push(method);
          if (method === "put") await guest.call(invocation, "NOTES", "put", args);
          throw new DriverInterrupted();
        },
        stop: async () => {},
      };
    },
    shutdown: async () => {},
  };
  const kernel = new Kernel(store, { container: () => driver });
  store.flows.bind((scope, appId, method, args, actor, onInvocation) =>
    kernel.runForFlow(scope, appId, method, args, actor, onInvocation),
  );
  try {
    const write = store.flows.create(org, workspace.id, "Marca", {
      version: 1,
      nodes: [
        { id: "start", kind: "trigger.manual" },
        {
          id: "write",
          kind: "app.invoke",
          appId: local.id,
          method: "put",
          arguments: [{ constant: "k" }, { constant: "hola" }],
        },
      ],
      edges: [{ from: "start", to: "write" }],
    });
    await store.flows.enable(org, write.id);
    const marked = await store.flows.run(org, write.id, null);
    assert.equal(marked.steps.find((step) => step.nodeId === "write")?.state, "unknown");
    assert.equal(
      db.prepare("SELECT effect_marker AS marker FROM flow_step WHERE run_id = ? AND node_id = 'write'").get(marked.id)
        ?.marker,
      1,
    );
    const plain = store.flows.create(org, workspace.id, "Limpia", {
      version: 1,
      nodes: [
        { id: "start", kind: "trigger.manual" },
        { id: "read", kind: "app.invoke", appId: local.id, method: "look", arguments: [] },
      ],
      edges: [{ from: "start", to: "read" }],
    });
    await store.flows.enable(org, plain.id);
    const unmarked = await store.flows.run(org, plain.id, null);
    assert.equal(unmarked.steps.find((step) => step.nodeId === "read")?.state, "failed");
    assert.equal(
      db.prepare("SELECT effect_marker AS marker FROM flow_step WHERE run_id = ? AND node_id = 'read'").get(unmarked.id)
        ?.marker,
      0,
    );
    assert.deepEqual(calls, ["put", "look"]);
  } finally {
    await kernel.shutdown();
  }
});

test("an unresolved SQL write settles unknown even when the App answers, and a recorded unknown is the control", async (t) => {
  const { store, org, workspace, app } = fixture(t);
  const local = app("Datos");
  const database = store.createResource(org, workspace.id, "sqlite");
  store.createGrant(org, local.id, database.id, "DB", ["exec"]);
  const kernel = new Kernel(store, {
    container: () => ({
      runtime: "container",
      async spawn(_spec, guest) {
        return {
          exited: new Promise<ExitReason>(() => {}),
          invoke: async (invocation, method, args) => {
            if (method === "init") throw new GuestMethodNotFound();
            await guest.call(invocation, "DB", "exec", args);
            return { answered: true };
          },
          stop: async () => {},
        };
      },
      shutdown: async () => {},
    }),
  });
  store.flows.bind((scope, appId, method, args, actor, onInvocation) =>
    kernel.runForFlow(scope, appId, method, args, actor, onInvocation),
  );
  const flow = store.flows.create(org, workspace.id, "Duda", {
    version: 1,
    nodes: [
      { id: "start", kind: "trigger.manual" },
      {
        id: "write",
        kind: "app.invoke",
        appId: local.id,
        method: "save",
        arguments: [{ constant: "CREATE TABLE note (n INTEGER)" }],
      },
    ],
    edges: [{ from: "start", to: "write" }],
  });
  await store.flows.enable(org, flow.id);
  const prepare = DatabaseSync.prototype.prepare;
  let mode: "record" | "defer" = "record";
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    const statement = prepare.call(this, sql);
    if (!sql.includes("INSERT INTO audit_event")) return statement;
    const run = statement.run;
    statement.run = (...args: unknown[]): ReturnType<typeof run> => {
      const detail = typeof args[6] === "string" ? (JSON.parse(args[6]) as { callId?: string; status?: string }) : null;
      const outcome = args[3] === "capability.call" && detail?.callId;
      if (outcome && (mode === "defer" || detail?.status !== "unknown"))
        throw new Error("control database write failed");
      return Reflect.apply(run, statement, args);
    };
    return statement;
  });
  const recorded = await store.flows.run(org, flow.id, null);
  assert.equal(recorded.steps.find((step) => step.nodeId === "write")?.state, "unknown");
  mode = "defer";
  const deferred = await store.flows.run(org, flow.id, null);
  assert.equal(deferred.steps.find((step) => step.nodeId === "write")?.state, "unknown");
  assert.equal(deferred.state, "blocked");
  await kernel.shutdown();
});

test("the step reducer accepts only the specified transitions", () => {
  const states: StepState[] = ["ready", "started", "waiting", "skipped", "done", "failed", "unknown"];
  const allowed = new Set([
    "ready:started",
    "ready:done",
    "ready:failed",
    "ready:waiting",
    "ready:skipped",
    "started:done",
    "started:failed",
    "started:unknown",
    "started:ready",
    "waiting:done",
    "waiting:failed",
    "unknown:ready",
    "unknown:failed",
  ]);
  for (const from of states) {
    for (const to of states) {
      const edge = `${from}:${to}`;
      if (allowed.has(edge)) assert.equal(transition(from, to), to, edge);
      else assert.throws(() => transition(from, to), /no permitida/, edge);
    }
  }
});

test("a non-owner cannot show, list, retry, or drop a run, and the owner can", async (t) => {
  const { store, org, workspace, app, member } = fixture(t);
  const local = app("Lista");
  let unknown = true;
  store.flows.bind(async (_scope, _appId, method, args, _actor, onInvocation) => {
    onInvocation("id");
    if (unknown) return { status: "done", value: { method, args }, unknownWrite: true, invocationId: "id" };
    return done({ method, args }, "id");
  });
  const flow = store.flows.create(org, workspace.id, "Ajena", chain(local.id, local.id));
  await store.flows.enable(org, flow.id);
  const blocked = await store.flows.run(org, flow.id, { item: "cajas" });
  assert.equal(blocked.state, "blocked");
  assert.throws(() => store.flows.show(member, blocked.id), /no está disponible/);
  assert.throws(() => store.flows.runs(member, flow.id), /no está disponible/);
  await assert.rejects(store.flows.retry(member, blocked.id), /no está disponible/);
  assert.throws(() => store.flows.drop(member, blocked.id), /no está disponible/);
  assert.equal(store.flows.show(org, blocked.id).id, blocked.id);
  assert.equal(
    store.flows.runs(org, flow.id).some((run) => run.id === blocked.id),
    true,
  );
  unknown = false;
  assert.equal((await store.flows.retry(org, blocked.id)).state, "done");
  unknown = true;
  const again = await store.flows.run(org, flow.id, { item: "cajas" });
  assert.equal(store.flows.drop(org, again.id).state, "failed");
});

test("only the owner lists a workspace's flows and reads a saved version, and the reads change nothing", async (t) => {
  const { store, db, org, workspace, otherWorkspace, app, member } = fixture(t);
  const local = app("Lista");
  const first = chain(local.id, local.id);
  const flow = store.flows.create(org, workspace.id, "Cadena", first);
  const foreign = app("Ajena", otherWorkspace.id);
  store.flows.create(org, otherWorkspace.id, "Otra", chain(foreign.id, foreign.id));
  const second = {
    ...first,
    nodes: first.nodes.map((node) => (node.id === "add" ? { ...node, method: "put" } : node)),
  };
  store.flows.update(org, flow.id, second);
  assert.throws(() => store.flows.list(member, workspace.id), /no está disponible/);
  assert.throws(() => store.flows.read(member, flow.id), /no está disponible/);
  const audit = store.listAudit(org).length;
  const versions = db.prepare("SELECT count(*) AS count FROM flow_version").get()?.count;
  assert.deepEqual(
    store.flows.list(org, workspace.id).map(({ id, name, version }) => ({ id, name, version })),
    [{ id: flow.id, name: "Cadena", version: 2 }],
  );
  const { flow: info, ...latest } = store.flows.read(org, flow.id);
  assert.deepEqual(info, store.flows.list(org, workspace.id)[0]);
  assert.deepEqual(latest, { version: 2, latest: 2, spec: second, sourced: false });
  assert.deepEqual(store.flows.read(org, flow.id, 1), {
    flow: info,
    version: 1,
    latest: 2,
    spec: first,
    sourced: false,
  });
  assert.throws(() => store.flows.read(org, flow.id, 3), /Esa versión no existe/);
  assert.equal(store.listAudit(org).length, audit);
  assert.equal(db.prepare("SELECT count(*) AS count FROM flow_version").get()?.count, versions);
});

test("a manual approval returns pending through dispatch, and an automatic write is applied", async (t) => {
  const { store, db, org, workspace, app } = fixture(t);
  const local = app("Notas");
  const resource = store.createResource(org, workspace.id, "kv");
  store.createGrant(org, local.id, resource.id, "MANUAL", ["put"], "manual");
  store.createGrant(org, local.id, resource.id, "AUTO", ["put"], "auto");
  const kernel = new Kernel(store, {
    container: () => ({
      runtime: "container",
      async spawn(_spec, guest) {
        return {
          exited: new Promise<ExitReason>(() => {}),
          invoke: async (invocation, method, args) => {
            if (method === "init") throw new GuestMethodNotFound();
            const binding = method === "propose" ? "MANUAL" : "AUTO";
            const result = await guest.call(invocation, binding, "put", args);
            return result.status;
          },
          stop: async () => {},
        };
      },
      shutdown: async () => {},
    }),
  });
  store.flows.bind((scope, appId, method, args, actor, onInvocation) =>
    kernel.runForFlow(scope, appId, method, args, actor, onInvocation),
  );
  const flow = store.flows.create(org, workspace.id, "Aprueba", {
    version: 1,
    nodes: [
      { id: "start", kind: "trigger.manual" },
      {
        id: "propose",
        kind: "app.invoke",
        appId: local.id,
        method: "propose",
        arguments: [{ constant: "k" }, { constant: "pendiente" }],
      },
      {
        id: "direct",
        kind: "app.invoke",
        appId: local.id,
        method: "direct",
        arguments: [{ constant: "k" }, { constant: "aplicado" }],
      },
    ],
    edges: [
      { from: "start", to: "propose" },
      { from: "propose", to: "direct" },
    ],
  });
  await store.flows.enable(org, flow.id);
  const run = await store.flows.run(org, flow.id, null);
  assert.equal(run.steps.find((step) => step.nodeId === "propose")?.output, "pending");
  assert.equal(run.steps.find((step) => step.nodeId === "direct")?.output, "done");
  assert.equal(run.state, "done");
  const proposed = db.prepare("SELECT state FROM action WHERE org_id = ? AND state = 'proposed'").all(org);
  assert.equal(proposed.length, 1);
  const marker = db
    .prepare("SELECT effect_marker AS marker FROM flow_step WHERE run_id = ? AND node_id = 'propose'")
    .get(run.id)?.marker;
  assert.equal(marker, 1);
  const stored = db
    .prepare("SELECT value FROM kv_entry WHERE org_id = ? AND resource_id = ? AND key = 'k'")
    .get(org, resource.id)?.value;
  assert.equal(stored, JSON.stringify("aplicado"));
  await kernel.shutdown();
});

test("a crash between a SQL effect and its outcome leaves the step unknown and does not run it again", {
  timeout: 20_000,
}, async (t) => {
  const dir = mkdtempSync(join(homedir(), ".agos-flow-sql-crash-"));
  const path = join(dir, "control.sqlite");
  const store = new Store(path, { freeDiskFraction: () => 1 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const org = store.createOrg();
  const workspace = store.createWorkspace(org, "Taller");
  const bundle = store.uploadBundle(org, "main.js", [{ path: "main.js", bytes: Uint8Array.of(1) }]);
  const created = store.createApp(org, "Datos", workspace.id, bundle.id, "container");
  const resource = store.createResource(org, workspace.id, "sqlite");
  store.createGrant(org, created.id, resource.id, "DB", ["exec"]);
  const flow = store.flows.create(org, workspace.id, "Choque", {
    version: 1,
    nodes: [
      { id: "start", kind: "trigger.manual" },
      {
        id: "write",
        kind: "app.invoke",
        appId: created.id,
        method: "save",
        arguments: [{ constant: "CREATE TABLE note (n INTEGER)" }],
      },
    ],
    edges: [{ from: "start", to: "write" }],
  });
  await store.flows.enable(org, flow.id);
  await store.close();
  const source = `
      import { GuestMethodNotFound } from ${JSON.stringify(new URL("../../protocol/src/index.ts", import.meta.url).href)};
      import { Kernel } from ${JSON.stringify(new URL("./kernel.ts", import.meta.url).href)};
      import { SqlPool } from ${JSON.stringify(new URL("./sqlite.ts", import.meta.url).href)};
      import { Store } from ${JSON.stringify(new URL("./store.ts", import.meta.url).href)};
      const [path, org, flowId] = process.argv.slice(1);
      const run = SqlPool.prototype.run;
      SqlPool.prototype.run = async function (request) {
        const result = await run.call(this, request);
        process.send?.("effect");
        return new Promise(() => {});
      };
      const store = new Store(path, { freeDiskFraction: () => 1 });
      const kernel = new Kernel(store, {
        container: () => ({
          runtime: "container",
          async spawn(_spec, guest) {
            return {
              exited: new Promise(() => {}),
              stop: async () => {},
              invoke: async (invocation, method, args) => {
                if (method === "init") throw new GuestMethodNotFound();
                await guest.call(invocation, "DB", "exec", args);
                return null;
              },
            };
          },
          shutdown: async () => {},
        }),
      });
      store.flows.bind((scope, appId, method, args, actor, onInvocation) =>
        kernel.runForFlow(scope, appId, method, args, actor, onInvocation),
      );
      await store.flows.run(org, flowId, null);
    `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", source, path, org, flow.id], {
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const exit = once(child, "exit");
  t.after(() => child.kill("SIGKILL"));
  await Promise.race([
    once(child, "message"),
    exit.then(([code, signal]) => {
      throw new Error(`El kernel terminó antes del efecto: ${code ?? signal}.`);
    }),
  ]);
  child.kill("SIGKILL");
  assert.deepEqual(await exit, [null, "SIGKILL"]);
  using seen = new DatabaseSync(path, { readOnly: true });
  const kinds = seen
    .prepare("SELECT kind FROM audit_event WHERE kind IN ('capability.effect.start', 'capability.call')")
    .all()
    .map((row) => row.kind);
  assert.ok(kinds.includes("capability.effect.start"));
  assert.equal(kinds.includes("capability.call"), false);
  assert.equal(seen.prepare("SELECT effect_marker AS marker FROM flow_step WHERE node_id = 'write'").get()?.marker, 1);
  const restarted = new Store(path, { freeDiskFraction: () => 1 });
  t.after(() => restarted.close());
  const calls: string[] = [];
  restarted.flows.bind(async (_scope, _appId, method, _args, _actor, onInvocation) => {
    onInvocation("again");
    calls.push(method);
    return done(null, "again");
  });
  restarted.flows.recover();
  const runId = restarted.flows.runs(org, flow.id)[0]?.id;
  assert.equal(restarted.flows.show(org, runId).steps.find((step) => step.nodeId === "write")?.state, "unknown");
  await restarted.flows.pump();
  assert.deepEqual(calls, []);
});

test("enabling a 50-node chain records every link from one growth snapshot", async (t) => {
  const { store, db, org, workspace, app } = fixture(t);
  const nodes = Array.from({ length: 49 }, (_, index) => app(`N${index}`));
  const source = mcpSource({
    sourceId: "north",
    sourceKey: "north-key",
    credentialRef: "AGOS_MCP_CREDENTIAL_NORTH",
    label: "Norte",
  });
  const first = nodes[0];
  assert.ok(first);
  recordRequirements(db, org, { kind: "app", id: first.id }, [source]);
  const spec = {
    version: 1,
    nodes: [
      { id: "start", kind: "trigger.manual" },
      ...nodes.map((item, index) => ({
        id: `n${index}`,
        kind: "app.invoke",
        appId: item.id,
        method: "list",
        arguments: [] as { constant: string }[],
      })),
    ],
    edges: [
      { from: "start", to: "n0" },
      ...nodes.slice(1).map((_, index) => ({ from: `n${index}`, to: `n${index + 1}` })),
    ],
  };
  const flow = store.flows.create(org, workspace.id, "Larga", spec);
  const prepare = DatabaseSync.prototype.prepare;
  let reads = 0;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    if (sql.includes("FROM flow_link") && /^\s*SELECT\b/i.test(sql)) reads += 1;
    return prepare.call(this, sql);
  });
  await store.flows.enable(org, flow.id);
  assert.equal(db.prepare("SELECT count(*) AS n FROM flow_link WHERE flow_id = ?").get(flow.id)?.n, 1176);
  const last = nodes[48];
  assert.ok(last);
  assert.deepEqual(effectiveRequirements(db, org, last.id), [source]);
  assert.ok(reads < 100, `flow_link was read ${reads} times`);
});

test("an App that only a flow started goes idle and frees its workspace process slot", async (t) => {
  const store = new Store(":memory:", { limits: { workspaceProcesses: 1 } });
  const driver: RuntimeDriver = {
    runtime: "container",
    async spawn() {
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
    async shutdown() {},
  };
  const kernel = new Kernel(store, { container: () => driver });
  t.after(async () => {
    await kernel.shutdown();
    await store.close();
  });
  const org = store.createOrg();
  const workspace = store.createWorkspace(org, "Taller");
  const bundle = store.uploadBundle(org, "main.js", [{ path: "main.js", bytes: Uint8Array.of(1) }]);
  const first = store.createApp(org, "Primera", workspace.id, bundle.id, "container");
  const second = store.createApp(org, "Segunda", workspace.id, bundle.id, "container");
  const actor = { kind: "flow", flowId: "flow-1", version: 1, runId: "run-1", stepId: "step-1" } as const;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  assert.equal((await kernel.runForFlow(org, first.id, "view", [], actor)).status, "done");
  // Control: while the flow's App holds the only slot, another App cannot start.
  await assert.rejects(kernel.runApp(org, second.id, "view", []), /Límite de procesos del workspace/);
  t.mock.timers.tick(60_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await kernel.runApp(org, second.id, "view", []), "ok", "the idle flow App released its slot");
});

test("a settlement the database rejects is saved again once storage recovers, and the App ran once", async (t) => {
  const { store, db, org, workspace, app } = fixture(t);
  const local = app("Notas");
  const poison = new Set<string>();
  let puts = 0;
  store.flows.bind(async (_scope, _appId, method, _args, _actor, onInvocation) => {
    const invocationId = `inv-${method}`;
    onInvocation(invocationId);
    const row = db.prepare("SELECT id FROM flow_step WHERE invocation_id = ?").get(invocationId) as
      | { id: string }
      | undefined;
    if (method === "put" && row) {
      puts += 1;
      poison.add(row.id);
      db.prepare("UPDATE flow_step SET effect_marker = 1 WHERE id = ?").run(row.id);
    }
    return done({ method }, invocationId);
  });
  const spec = (method: string) => ({
    version: 1,
    nodes: [
      { id: "start", kind: "trigger.manual" },
      { id: "write", kind: "app.invoke", appId: local.id, method, arguments: [] as [] },
    ],
    edges: [{ from: "start", to: "write" }],
  });
  const failing = store.flows.create(org, workspace.id, "Falla", spec("put"));
  const other = store.flows.create(org, workspace.id, "Sigue", spec("look"));
  await store.flows.enable(org, failing.id);
  await store.flows.enable(org, other.id);
  const prepare = DatabaseSync.prototype.prepare;
  let saves = 0;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    const statement = prepare.call(this, sql);
    if (!sql.includes("UPDATE flow_step SET state = ?, error = ?, output = ?")) return statement;
    const run = statement.run;
    statement.run = (...args: unknown[]): ReturnType<typeof run> => {
      const stepId = args[4];
      if (typeof stepId === "string" && poison.has(stepId)) {
        saves += 1;
        throw new Error("sqlite refuses");
      }
      return Reflect.apply(run, statement, args);
    };
    return statement;
  });
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => {
    unhandled.push(error);
  };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stuck = store.flows.run(org, failing.id, null);
  const outcome = stuck.then(
    (run) => ({ ok: true as const, run }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  const moving = store.flows.run(org, other.id, null);
  const original = db.prepare("SELECT id FROM flow_run WHERE flow_id = ?").get(failing.id) as { id: string };
  while (saves < 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await moving).state, "done");
  assert.deepEqual(unhandled, []);
  const step = db
    .prepare(
      `SELECT s.state, s.effect_marker AS marker FROM flow_step s
       JOIN flow_run r ON r.org_id = s.org_id AND r.id = s.run_id
       WHERE r.flow_id = ? AND s.node_id = 'write'`,
    )
    .get(failing.id) as { state: string; marker: number };
  assert.equal(step.state, "started");
  assert.equal(step.marker, 1);
  assert.equal(puts, 1, "control: the App was invoked before the save failed");
  poison.clear();
  t.mock.timers.tick(SAVE_BACKOFF_MS[0]);
  await new Promise((resolve) => setImmediate(resolve));
  const finished = await outcome;
  assert.equal(finished.ok, true, finished.ok ? "" : String(finished.error));
  if (!finished.ok) return;
  assert.equal(finished.run.id, original.id, "the original run finishes after storage recovers");
  assert.equal(finished.run.state, "done");
  assert.equal(puts, 1, "the App is not invoked again to save the result");
});

test("a second run starts a new process when the shared one exits while it waits", async (t) => {
  const { store, db, org, workspace, app } = fixture(t);
  const local = app("Notas");
  let holding = false;
  let releaseHold: () => void = () => {};
  const hold = new Promise<void>((resolve) => {
    releaseHold = resolve;
  });
  let puts = 0;
  let spawns = 0;
  const kernel = new Kernel(store, {
    container: () => ({
      runtime: "container",
      async spawn(_spec, guest) {
        const generation = ++spawns;
        let exit: (reason: ExitReason) => void = () => {};
        const exited = new Promise<ExitReason>((resolve) => {
          exit = resolve;
        });
        return {
          exited,
          stop: async () => exit("stopped"),
          invoke: async (invocation, method, args) => {
            if (method === "init") throw new GuestMethodNotFound();
            if (generation === 1) {
              puts += 1;
              await guest.call(invocation, "NOTES", "put", args);
              holding = true;
              await hold;
              exit("exited");
              await new Promise((resolve) => setImmediate(resolve));
              throw new DriverInterrupted();
            }
            return "ok";
          },
        };
      },
      shutdown: async () => {},
    }),
  });
  try {
    store.flows.bind((scope, appId, method, args, actor, onInvocation) =>
      kernel.runForFlow(scope, appId, method, args, actor, onInvocation),
    );
    const flow = store.flows.create(org, workspace.id, "Compartida", {
      version: 1,
      nodes: [
        { id: "start", kind: "trigger.manual" },
        {
          id: "write",
          kind: "app.invoke",
          appId: local.id,
          method: "put",
          arguments: [{ constant: "k" }, { constant: "hola" }],
        },
      ],
      edges: [{ from: "start", to: "write" }],
    });
    await store.flows.enable(org, flow.id);
    const first = store.flows.run(org, flow.id, null);
    const second = store.flows.run(org, flow.id, null);
    while (!holding) await new Promise((resolve) => setImmediate(resolve));
    for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setImmediate(resolve));
    releaseHold();
    const runs = await Promise.all([first, second]);
    const interrupted = runs.find((run) => run.steps.find((step) => step.nodeId === "write")?.state === "unknown");
    const continued = runs.find((run) => run.state === "done");
    assert.ok(interrupted, "control: an interruption after the write stays unknown");
    assert.equal(puts, 1, "control: the admitted write is not run again");
    assert.ok(continued, "the run that was waiting starts on a new process");
    assert.equal(spawns, 2);
    const marker = db
      .prepare("SELECT effect_marker AS marker FROM flow_step WHERE run_id = ? AND node_id = 'write'")
      .get(interrupted.id)?.marker;
    assert.equal(marker, 1);
  } finally {
    await kernel.shutdown();
  }
});

test("a process that exits after init is replaced and the method runs once", async (t) => {
  const { store, org, workspace, app } = fixture(t);
  const local = app("Notas");
  let spawns = 0;
  let methods = 0;
  let inits = 0;
  const kernel = new Kernel(store, {
    container: () => ({
      runtime: "container",
      async spawn() {
        const generation = ++spawns;
        let exit: (reason: ExitReason) => void = () => {};
        const exited = new Promise<ExitReason>((resolve) => {
          exit = resolve;
        });
        let dead = false;
        return {
          exited,
          stop: async () => exit("stopped"),
          invoke: async (_invocation, method) => {
            if (dead) throw new GuestError("process_exited", "El proceso terminó.");
            if (method === "init") {
              inits += 1;
              if (generation === 1) {
                dead = true;
                exit("exited");
              }
              return null;
            }
            methods += 1;
            return "ok";
          },
        };
      },
      shutdown: async () => {},
    }),
  });
  try {
    store.flows.bind((scope, appId, method, args, actor, onInvocation) =>
      kernel.runForFlow(scope, appId, method, args, actor, onInvocation),
    );
    const flow = store.flows.create(org, workspace.id, "Tras init", {
      version: 1,
      nodes: [
        { id: "start", kind: "trigger.manual" },
        { id: "write", kind: "app.invoke", appId: local.id, method: "put", arguments: [] },
      ],
      edges: [{ from: "start", to: "write" }],
    });
    await store.flows.enable(org, flow.id);
    const run = await store.flows.run(org, flow.id, null);
    assert.equal(run.state, "done");
    assert.equal(run.steps.find((step) => step.nodeId === "write")?.output, "ok");
    assert.equal(inits, 1, "control: a recorded init is not run again");
    assert.equal(methods, 1, "the method runs once, on the replacement process");
    assert.equal(spawns, 2);
  } finally {
    await kernel.shutdown();
  }
});

test("a start the database rejects is not relaunched in a tight loop", async (t) => {
  const { store, db, org, workspace, app } = fixture(t);
  const local = app("Notas");
  let calls = 0;
  store.flows.bind(async (_scope, _appId, method, _args, _actor, onInvocation) => {
    calls += 1;
    onInvocation(`inv-${method}`);
    return done(null, `inv-${method}`);
  });
  const spec = (method: string) => ({
    version: 1,
    nodes: [
      { id: "start", kind: "trigger.manual" },
      { id: "write", kind: "app.invoke", appId: local.id, method, arguments: [] as [] },
    ],
    edges: [{ from: "start", to: "write" }],
  });
  const failing = store.flows.create(org, workspace.id, "Falla", spec("put"));
  const other = store.flows.create(org, workspace.id, "Sigue", spec("look"));
  await store.flows.enable(org, failing.id);
  await store.flows.enable(org, other.id);
  const prepare = DatabaseSync.prototype.prepare;
  let starts = 0;
  let released = false;
  const cap = SAVE_BACKOFF_MS.length + 2;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    const statement = prepare.call(this, sql);
    if (sql !== "UPDATE flow_step SET state = 'started' WHERE org_id = ? AND id = ?") return statement;
    const run = statement.run;
    const ownerOf = prepare.call(
      this,
      `SELECT r.flow_id AS flowId FROM flow_step s
       JOIN flow_run r ON r.org_id = s.org_id AND r.id = s.run_id WHERE s.id = ?`,
    );
    statement.run = (...args: unknown[]): ReturnType<typeof run> => {
      const stepId = args[1];
      const row = typeof stepId === "string" ? (ownerOf.get(stepId) as { flowId: string } | undefined) : undefined;
      if (row?.flowId !== failing.id) return Reflect.apply(run, statement, args);
      starts += 1;
      if (starts > cap) {
        released = true;
        return Reflect.apply(run, statement, args);
      }
      throw new Error("sqlite refuses");
    };
    return statement;
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stuck = store.flows.run(org, failing.id, null);
  stuck.catch(() => {});
  const moving = store.flows.run(org, other.id, null);
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  await flush();
  assert.equal(released, false, "control: a tight loop would have blown the attempt cap");
  assert.equal(starts, 1);
  assert.equal((await moving).state, "done", "another flow still advances");
  assert.equal(calls, 1, "control: only the other flow's App ran");
  for (const delay of SAVE_BACKOFF_MS) {
    const before: number = starts;
    t.mock.timers.tick(delay - 1);
    await flush();
    assert.equal(starts, before, "the step stays out of the scheduler during the backoff");
    t.mock.timers.tick(1);
    await flush();
  }
  assert.equal(starts, SAVE_BACKOFF_MS.length + 1);
  assert.equal(released, false);
  await assert.rejects(stuck, /No se pudo guardar el paso/);
  assert.equal(calls, 1, "the App is not invoked when the start cannot be recorded");
  const run = db.prepare("SELECT state FROM flow_run WHERE flow_id = ?").get(failing.id) as { state: string };
  assert.equal(run.state, "failed");
});

test("recovery activates a paused run when blocked runs free their slots, and leaves it paused when they do not", async (t) => {
  const { store, db, org, workspace, otherWorkspace, app } = fixture(t);
  const local = app("Notas");
  const elsewhere = app("Otra", otherWorkspace.id);
  const specFor = (appId: string) => ({
    version: 1,
    nodes: [
      { id: "start", kind: "trigger.manual" },
      { id: "write", kind: "app.invoke", appId, method: "put", arguments: [] as [] },
    ],
    edges: [{ from: "start", to: "write" }],
  });
  const flow = store.flows.create(org, workspace.id, "Llena", specFor(local.id));
  const parked = store.flows.create(org, workspace.id, "Espera", specFor(local.id));
  const controlFlow = store.flows.create(org, otherWorkspace.id, "Control", specFor(elsewhere.id));
  const controlParked = store.flows.create(org, otherWorkspace.id, "Quieta", specFor(elsewhere.id));
  for (const item of [flow, parked, controlFlow, controlParked]) await store.flows.enable(org, item.id);
  const finish = async (flowId: string, count: number) => {
    const ids: string[] = [];
    for (let index = 0; index < count; index++) ids.push((await store.flows.run(org, flowId, null)).id);
    return ids;
  };
  const full = await finish(flow.id, 10);
  const waiting = (await store.flows.run(org, parked.id, null)).id;
  const controlFull = await finish(controlFlow.id, 10);
  const controlWaiting = (await store.flows.run(org, controlParked.id, null)).id;
  const rewind = (ids: string[], marker: number) => {
    for (const id of ids) {
      db.prepare("UPDATE flow_run SET state = 'active' WHERE id = ?").run(id);
      db.prepare(
        "UPDATE flow_step SET state = 'started', effect_marker = ?, restart_retried = 0 WHERE run_id = ? AND node_id = 'write'",
      ).run(marker, id);
    }
  };
  rewind(full, 1);
  rewind(controlFull, 0);
  for (const id of [waiting, controlWaiting]) {
    db.prepare("UPDATE flow_run SET state = 'paused' WHERE id = ?").run(id);
    db.prepare("UPDATE flow_step SET state = 'ready' WHERE run_id = ? AND node_id = 'write'").run(id);
  }
  const calls: string[] = [];
  store.flows.bind(async (_scope, _appId, method, _args, _actor, onInvocation) => {
    onInvocation("de-nuevo");
    calls.push(method);
    return done(null, "de-nuevo");
  });
  store.flows.recover();
  assert.equal(store.flows.show(org, waiting).state, "active");
  assert.equal(store.flows.show(org, controlWaiting).state, "paused");
  await store.flows.pump();
  assert.equal(store.flows.show(org, waiting).state, "done");
  assert.ok(calls.includes("put"));
});

test("a second flow gets the workspace-limit error while the first completes", async (t) => {
  const store = new Store(":memory:", { limits: { workspaceProcesses: 1 } });
  let release: () => void = () => {};
  let held = false;
  const driver: RuntimeDriver = {
    runtime: "container",
    async spawn() {
      const { promise, resolve } = Promise.withResolvers<ExitReason>();
      return {
        exited: promise,
        stop: async () => resolve("stopped"),
        invoke: async (_invocation, method) => {
          if (method === "init") throw new GuestMethodNotFound();
          if (method === "hold") {
            held = true;
            await new Promise<void>((resolveHold) => {
              release = resolveHold;
            });
          }
          return "ok";
        },
      };
    },
    async shutdown() {},
  };
  const kernel = new Kernel(store, { container: () => driver });
  t.after(async () => {
    release();
    await kernel.shutdown();
    await store.close();
  });
  store.flows.bind((scope, appId, method, args, actor, onInvocation) =>
    kernel.runForFlow(scope, appId, method, args, actor, onInvocation),
  );
  const org = store.createOrg();
  const workspace = store.createWorkspace(org, "Taller");
  const bundle = store.uploadBundle(org, "main.js", [{ path: "main.js", bytes: Uint8Array.of(1) }]);
  const first = store.createApp(org, "Primera", workspace.id, bundle.id, "container");
  const second = store.createApp(org, "Segunda", workspace.id, bundle.id, "container");
  const spec = (appId: string, method: string) => ({
    version: 1,
    nodes: [
      { id: "start", kind: "trigger.manual" },
      { id: "step", kind: "app.invoke", appId, method, arguments: [] as [] },
    ],
    edges: [{ from: "start", to: "step" }],
  });
  const busy = store.flows.create(org, workspace.id, "Ocupa", spec(first.id, "hold"));
  const next = store.flows.create(org, workspace.id, "Otro", spec(second.id, "view"));
  await store.flows.enable(org, busy.id);
  await store.flows.enable(org, next.id);
  const pending = store.flows.run(org, busy.id, null);
  while (!held) await new Promise((resolve) => setImmediate(resolve));
  const blocked = await store.flows.run(org, next.id, null);
  const step = blocked.steps.find((item) => item.nodeId === "step");
  assert.equal(step?.state, "failed");
  assert.match(step?.error ?? "", /Límite de procesos del workspace/);
  release();
  assert.equal((await pending).state, "done");
});

test("a paused run is not started when its save retry fires", async (t) => {
  const { store, db, org, workspace, otherWorkspace, app } = fixture(t);
  const local = app("Notas");
  const elsewhere = app("Otra", otherWorkspace.id);
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  t.after(release);
  let victimId = "";
  let controlId = "";
  let fillerId = "";
  let resumedId = "";
  let victimStarts = 0;
  let controlStarts = 0;
  let held = 0;
  let resumedStarts = 0;
  store.flows.bind(async (_scope, _appId, _method, _args, actor, onInvocation) => {
    const invocationId = `inv-${victimStarts + controlStarts + held + resumedStarts + 1}`;
    onInvocation(invocationId);
    if (actor.kind === "flow" && actor.flowId === victimId) victimStarts += 1;
    else if (actor.kind === "flow" && actor.flowId === controlId) {
      controlStarts += 1;
      await gate;
    } else if (actor.kind === "flow" && actor.flowId === fillerId) {
      held += 1;
      await gate;
    } else if (actor.kind === "flow" && actor.flowId === resumedId) resumedStarts += 1;
    return done(null, invocationId);
  });
  const spec = (appId: string) => ({
    version: 1,
    nodes: [
      { id: "start", kind: "trigger.manual" },
      { id: "write", kind: "app.invoke", appId, method: "put", arguments: [] as [] },
    ],
    edges: [{ from: "start", to: "write" }],
  });
  const victim = store.flows.create(org, workspace.id, "Pausa", spec(local.id));
  const control = store.flows.create(org, workspace.id, "Sigue", spec(local.id));
  const filler = store.flows.create(org, workspace.id, "Llena", spec(local.id));
  const resumed = store.flows.create(org, otherWorkspace.id, "Retoma", spec(elsewhere.id));
  victimId = victim.id;
  controlId = control.id;
  fillerId = filler.id;
  resumedId = resumed.id;
  for (const item of [victim, control, filler, resumed]) await store.flows.enable(org, item.id);
  const prepare = DatabaseSync.prototype.prepare;
  const failedOnce = new Set<string>();
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    const statement = prepare.call(this, sql);
    if (sql !== "UPDATE flow_step SET state = 'started' WHERE org_id = ? AND id = ?") return statement;
    const run = statement.run;
    const ownerOf = prepare.call(
      this,
      `SELECT r.flow_id AS flowId FROM flow_step s
       JOIN flow_run r ON r.org_id = s.org_id AND r.id = s.run_id WHERE s.id = ?`,
    );
    statement.run = (...args: unknown[]): ReturnType<typeof run> => {
      const stepId = args[1];
      const row = typeof stepId === "string" ? (ownerOf.get(stepId) as { flowId: string } | undefined) : undefined;
      const watched = row?.flowId === victimId || row?.flowId === controlId || row?.flowId === resumedId;
      if (watched && row && !failedOnce.has(row.flowId)) {
        failedOnce.add(row.flowId);
        throw new Error("sqlite refuses");
      }
      return Reflect.apply(run, statement, args);
    };
    return statement;
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const victimRun = store.flows.run(org, victim.id, null);
  const controlRun = store.flows.run(org, control.id, null);
  const resumedRun = store.flows.run(org, resumed.id, null);
  for (const pending of [victimRun, controlRun, resumedRun]) pending.catch(() => {});
  for (let turn = 0; turn < 20 && failedOnce.size < 3; turn++) await flush();
  assert.equal(failedOnce.size, 3, "control: each run failed its first start write");
  store.flows.disable(org, victim.id);
  store.flows.disable(org, resumed.id);
  const fillers = Array.from({ length: MAX_IN_FLIGHT - 1 }, () => store.flows.run(org, filler.id, null));
  for (const pending of fillers) pending.catch(() => {});
  for (let turn = 0; turn < 40 && held < MAX_IN_FLIGHT - 1; turn++) await flush();
  assert.equal(held, MAX_IN_FLIGHT - 1);
  await store.flows.enable(org, victim.id);
  const victimRow = db.prepare("SELECT id, state FROM flow_run WHERE flow_id = ?").get(victim.id) as {
    id: string;
    state: string;
  };
  assert.equal(victimRow.state, "paused");
  let resumedDone = false;
  const enabling = store.flows.enable(org, resumed.id).then(() => {
    resumedDone = true;
  });
  for (let turn = 0; turn < 20 && !resumedDone; turn++) await flush();
  assert.equal(resumedDone, true, "the scheduler starts a resumed run without waiting for the old retry");
  assert.equal(resumedStarts, 1);
  await enabling;
  t.mock.timers.tick(SAVE_BACKOFF_MS[0]);
  for (let turn = 0; turn < 20 && controlStarts < 1; turn++) await flush();
  assert.equal(victimStarts, 0, "a paused run is not started by its retry");
  assert.equal(store.flows.show(org, victimRow.id).state, "paused");
  assert.equal(controlStarts, 1, "an active run's retry still starts the step");
  release();
  await Promise.all([victimRun, controlRun, resumedRun, ...fillers].map((pending) => pending.catch(() => undefined)));
});

test("a start failure is saved when storage recovers and frees the slot", async (t) => {
  const { store, db, org, workspace, otherWorkspace, app } = fixture(t);
  const local = app("Notas");
  const elsewhere = app("Otra", otherWorkspace.id);
  const following = app("Sigue");
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  let failingId = "";
  let nextId = "";
  let parkedId = "";
  let waitingId = "";
  let blockedInvokes = 0;
  let nextInvokes = 0;
  let resumedInvokes = 0;
  store.flows.bind(async (_scope, _appId, method, _args, actor, onInvocation) => {
    const invocationId = `inv-${blockedInvokes + nextInvokes + resumedInvokes + 1}`;
    onInvocation(invocationId);
    if (actor.kind === "flow" && (actor.flowId === failingId || actor.flowId === parkedId)) blockedInvokes += 1;
    if (actor.kind === "flow" && actor.flowId === nextId) nextInvokes += 1;
    if (actor.kind === "flow" && actor.flowId === waitingId) resumedInvokes += 1;
    return done({ method }, invocationId);
  });
  const spec = (appId: string) => ({
    version: 1,
    nodes: [
      { id: "start", kind: "trigger.manual" },
      { id: "write", kind: "app.invoke", appId, method: "put", arguments: [] as [] },
    ],
    edges: [{ from: "start", to: "write" }],
  });
  const failing = store.flows.create(org, workspace.id, "Falla", spec(local.id));
  const next = store.flows.create(org, workspace.id, "Sigue", spec(following.id));
  const waiting = store.flows.create(org, workspace.id, "Espera", spec(local.id));
  const parked = store.flows.create(org, otherWorkspace.id, "Quieta", spec(elsewhere.id));
  failingId = failing.id;
  nextId = next.id;
  waitingId = waiting.id;
  parkedId = parked.id;
  for (const item of [failing, next, waiting, parked]) await store.flows.enable(org, item.id);
  const parkedRunId = randomUUID();
  const waitingRunId = randomUUID();
  const now = Date.now();
  const insertRun = db.prepare(
    `INSERT INTO flow_run (org_id, id, flow_id, version, workspace_id, state, input, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'null', ?, ?)`,
  );
  insertRun.run(org, parkedRunId, parked.id, parked.version, otherWorkspace.id, "active", now, now);
  insertRun.run(org, waitingRunId, waiting.id, waiting.version, workspace.id, "paused", now, now);
  const insertStep = db.prepare(
    `INSERT INTO flow_step (org_id, id, run_id, node_id, position, state) VALUES (?, ?, ?, ?, ?, 'ready')`,
  );
  insertStep.run(org, randomUUID(), parkedRunId, "start", 0);
  insertStep.run(org, randomUUID(), parkedRunId, "write", 1);
  insertStep.run(org, randomUUID(), waitingRunId, "start", 0);
  insertStep.run(org, randomUUID(), waitingRunId, "write", 1);
  const prepare = DatabaseSync.prototype.prepare;
  let recordFailure = false;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    const statement = prepare.call(this, sql);
    const started = sql === "UPDATE flow_step SET state = 'started' WHERE org_id = ? AND id = ?";
    const settled = sql.includes("UPDATE flow_step SET state = ?, error = ?, output = ?");
    if (!started && !settled) return statement;
    const run = statement.run;
    const ownerOf = prepare.call(
      this,
      `SELECT r.flow_id AS flowId FROM flow_step s
       JOIN flow_run r ON r.org_id = s.org_id AND r.id = s.run_id WHERE s.id = ?`,
    );
    statement.run = (...args: unknown[]): ReturnType<typeof run> => {
      if (recordFailure) return Reflect.apply(run, statement, args);
      const stepId = started ? args[1] : args[4];
      const row = typeof stepId === "string" ? (ownerOf.get(stepId) as { flowId: string } | undefined) : undefined;
      const blocked = row?.flowId === failingId || row?.flowId === parkedId;
      if (blocked && (started || args[0] === "failed")) throw new Error("sqlite refuses");
      return Reflect.apply(run, statement, args);
    };
    return statement;
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let pumpDone = false;
  let pumpError: unknown;
  const pumping = store.flows.pump().then(
    () => {
      pumpDone = true;
    },
    (error: unknown) => {
      pumpDone = true;
      pumpError = error;
    },
  );
  await flush();
  let settled = 0;
  const pending = [];
  for (let index = 0; index < MAX_IN_FLIGHT; index++) {
    pending.push(
      store.flows.run(org, failing.id, null).then(
        () => {
          settled += 1;
          return "ok";
        },
        (error: unknown) => {
          settled += 1;
          return error;
        },
      ),
    );
    await flush();
  }
  for (const delay of SAVE_BACKOFF_MS) {
    t.mock.timers.tick(delay);
    await flush();
  }
  await flush();
  assert.equal(settled, MAX_IN_FLIGHT, "the waiter hears the error once the backoff is exhausted");
  assert.equal(blockedInvokes, 0, "the App is not invoked to record the failure");
  assert.equal(resumedInvokes, 0, "control: the paused run stays parked while the slots are full");
  await assert.rejects(store.flows.run(org, failing.id, null), /flow_busy/);
  recordFailure = true;
  t.mock.timers.tick(SAVE_BACKOFF_MS[0]);
  for (let turn = 0; turn < 40 && (settled < MAX_IN_FLIGHT || !pumpDone || resumedInvokes < 1); turn++) {
    await flush();
  }
  assert.equal(pumpDone, true, "pump does not hang");
  assert.equal(resumedInvokes, 1, "the paused run in the same workspace resumes exactly once");
  const errors = await Promise.all(pending);
  for (const error of errors) assert.match(String(error), /No se pudo guardar el paso/);
  const states = db.prepare("SELECT state FROM flow_run WHERE flow_id = ?").all(failing.id) as { state: string }[];
  assert.equal(states.length, MAX_IN_FLIGHT);
  assert.ok(states.every((row) => row.state === "failed"));
  assert.equal(
    (db.prepare("SELECT state FROM flow_run WHERE id = ?").get(parkedRunId) as { state: string }).state,
    "failed",
  );
  assert.equal((await store.flows.run(org, next.id, null)).state, "done");
  assert.equal(nextInvokes, 1, "a new run proceeds once the slot is free");
  assert.equal(blockedInvokes, 0);
  assert.equal(resumedInvokes, 1);
  assert.equal(
    (db.prepare("SELECT state FROM flow_run WHERE id = ?").get(waitingRunId) as { state: string }).state,
    "done",
  );
  assert.equal(pumpError, undefined, "pump resolves");
  await pumping;
});

test("a refused pause wakes the waiter and retries on the save backoff", async (t) => {
  const { store, db, org, workspace, app } = fixture(t);
  const local = app("Notas");
  const other = app("Otra");
  const spec = (appId: string) => ({
    version: 1,
    nodes: [
      { id: "start", kind: "trigger.manual" },
      { id: "write", kind: "app.invoke", appId, method: "put", arguments: [] as [] },
    ],
    edges: [{ from: "start", to: "write" }],
  });
  const sibling = store.flows.create(org, workspace.id, "Sigue", spec(other.id));
  const victim = store.flows.create(org, workspace.id, "Pausa", spec(local.id));
  await store.flows.enable(org, sibling.id);
  await store.flows.enable(org, victim.id);
  let held = 0;
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  store.flows.bind(async (_scope, _appId, _method, _args, _actor, onInvocation) => {
    onInvocation(`inv-${held + 1}`);
    held += 1;
    await gate;
    return { status: "busy" };
  });
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => {
    unhandled.push(error);
  };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  let siblingSettled = false;
  let victimSettled = false;
  const siblingRun = store.flows.run(org, sibling.id, null).then(
    () => {
      siblingSettled = true;
    },
    () => {
      siblingSettled = true;
    },
  );
  const victimRun = store.flows.run(org, victim.id, null).then(
    () => {
      victimSettled = true;
    },
    () => {
      victimSettled = true;
    },
  );
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  for (let turn = 0; turn < 40 && held < 2; turn++) await flush();
  assert.equal(held, 2, "control: both steps are in flight");
  store.flows.disable(org, sibling.id);
  store.flows.disable(org, victim.id);
  let allowPause = false;
  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    const statement = prepare.call(this, sql);
    if (
      sql !== "UPDATE flow_run SET state = 'paused', updated_at = ? WHERE org_id = ? AND id = ? AND state = 'active'"
    ) {
      return statement;
    }
    const run = statement.run;
    const ownerOf = prepare.call(this, "SELECT flow_id AS flowId FROM flow_run WHERE id = ?");
    statement.run = (...args: unknown[]): ReturnType<typeof run> => {
      if (allowPause) return Reflect.apply(run, statement, args);
      const runId = args[2];
      const row = typeof runId === "string" ? (ownerOf.get(runId) as { flowId: string } | undefined) : undefined;
      if (row?.flowId === victim.id) throw new Error("sqlite refuses");
      return Reflect.apply(run, statement, args);
    };
    return statement;
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  release();
  for (let turn = 0; turn < 40 && (!siblingSettled || !victimSettled); turn++) await flush();
  assert.equal(siblingSettled, true, "control: an accepted pause wakes the waiter");
  assert.equal(victimSettled, true, "a refused pause still wakes the waiter");
  assert.deepEqual(unhandled, [], "the scheduler does not reject in the background");
  const stateOf = (flowId: string) =>
    (db.prepare("SELECT state FROM flow_run WHERE flow_id = ?").get(flowId) as { state: string }).state;
  assert.equal(stateOf(sibling.id), "paused", "control: a pause the database accepts lands immediately");
  assert.equal(stateOf(victim.id), "active", "control: the refused pause has not landed");
  allowPause = true;
  t.mock.timers.tick(SAVE_BACKOFF_MS[0]);
  for (let turn = 0; turn < 20 && stateOf(victim.id) !== "paused"; turn++) await flush();
  assert.equal(stateOf(victim.id), "paused");
  assert.equal(held, 2, "the App is not invoked again to pause the run");
  await Promise.all([siblingRun, victimRun]);
});

test("a flow step waiting at the gate when close begins is never dispatched", async (t) => {
  const { store, org, workspace, app } = fixture(t);
  const local = app("Notas");
  const methods: string[] = [];
  let releaseHold: () => void = () => {};
  const hold = new Promise<void>((resolve) => {
    releaseHold = resolve;
  });
  let holding = false;
  const kernel = new Kernel(store, {
    container: () => ({
      runtime: "container",
      async spawn() {
        const { promise, resolve } = Promise.withResolvers<ExitReason>();
        return {
          exited: promise,
          stop: async () => resolve("stopped"),
          invoke: async (_invocation, method) => {
            if (method === "init") throw new GuestMethodNotFound();
            methods.push(method);
            if (method === "hold") {
              holding = true;
              await hold;
            }
            return "ok";
          },
        };
      },
      shutdown: async () => {},
    }),
  });
  store.flows.bind((scope, appId, method, args, actor, onInvocation) =>
    kernel.runForFlow(scope, appId, method, args, actor, onInvocation),
  );
  const holder = kernel.runApp(org, local.id, "hold", []);
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  for (let turn = 0; turn < 40 && !holding; turn++) await flush();
  assert.equal(holding, true, "control: a write holds the App gate");
  const flow = store.flows.create(org, workspace.id, "Espera", {
    version: 1,
    nodes: [
      { id: "start", kind: "trigger.manual" },
      { id: "write", kind: "app.invoke", appId: local.id, method: "put", arguments: [] },
    ],
    edges: [{ from: "start", to: "write" }],
  });
  await store.flows.enable(org, flow.id);
  const pending = store.flows.run(org, flow.id, null).catch((error: unknown) => error);
  for (let turn = 0; turn < 40 && store.gates.state(gateKey(org, local.id)).waiting < 1; turn++) await flush();
  assert.equal(store.gates.state(gateKey(org, local.id)).waiting, 1, "control: the step is waiting at the gate");
  assert.equal(methods.includes("put"), false, "control: the method is not dispatched yet");
  kernel.close();
  store.flows.close();
  releaseHold();
  await holder;
  for (let turn = 0; turn < 20; turn++) await flush();
  assert.equal(
    methods.filter((method) => method === "put").length,
    0,
    "a step waiting at the gate is never dispatched",
  );
  await pending;
  await kernel.shutdown();
});

test("a pump-owned step that answers after the store closed is recovered from its marker", async (t) => {
  const dir = mkdtempSync(join(homedir(), ".agos-flow-stop-"));
  const path = join(dir, "control.sqlite");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(path, { freeDiskFraction: () => 1 });
  const db = new DatabaseSync(path);
  const org = store.createOrg();
  const workspace = store.createWorkspace(org, "Taller");
  const bundle = store.uploadBundle(org, "main.js", [{ path: "main.js", bytes: Uint8Array.of(1) }]);
  const markedApp = store.createApp(org, "Marca", workspace.id, bundle.id, "container");
  const plainApp = store.createApp(org, "Limpia", workspace.id, bundle.id, "container");
  const spec = (appId: string, method: string) => ({
    version: 1,
    nodes: [
      { id: "start", kind: "trigger.manual" as const },
      { id: "write", kind: "app.invoke" as const, appId, method, arguments: [] as [] },
    ],
    edges: [{ from: "start" as const, to: "write" as const }],
  });
  const marked = store.flows.create(org, workspace.id, "Marca", spec(markedApp.id, "put"));
  const plain = store.flows.create(org, workspace.id, "Limpia", spec(plainApp.id, "look"));
  await store.flows.enable(org, marked.id);
  await store.flows.enable(org, plain.id);
  const now = Date.now();
  const insertRun = db.prepare(
    `INSERT INTO flow_run (org_id, id, flow_id, version, workspace_id, state, input, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'active', 'null', ?, ?)`,
  );
  const insertStep = db.prepare(
    `INSERT INTO flow_step (org_id, id, run_id, node_id, position, state) VALUES (?, ?, ?, ?, ?, 'ready')`,
  );
  const seed = (flow: { id: string; version: number }) => {
    const runId = randomUUID();
    insertRun.run(org, runId, flow.id, flow.version, workspace.id, now, now);
    insertStep.run(org, randomUUID(), runId, "start", 0);
    insertStep.run(org, randomUUID(), runId, "write", 1);
    return runId;
  };
  const markedRun = seed(marked);
  const plainRun = seed(plain);
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const seen: string[] = [];
  store.flows.bind(async (_scope, _appId, method, _args, actor, onInvocation) => {
    const invocationId = `inv-${method}`;
    onInvocation(invocationId);
    if (method === "put" && actor.kind === "flow") markFlowEffect(db, org, actor.stepId);
    seen.push(method);
    await gate;
    return done(method, invocationId);
  });
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => {
    unhandled.push(error);
  };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  const discarded = store.flows.pump().catch((error: unknown) => error);
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  for (let turn = 0; turn < 40 && seen.length < 2; turn++) await flush();
  assert.deepEqual(seen.toSorted(), ["look", "put"], "control: pump owns both steps");
  db.close();
  await store.close();
  let sqliteAfterClose = 0;
  const prepare = DatabaseSync.prototype.prepare;
  const exec = DatabaseSync.prototype.exec;
  const runStatement = StatementSync.prototype.run;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    sqliteAfterClose += 1;
    return prepare.call(this, sql);
  });
  t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    sqliteAfterClose += 1;
    return exec.call(this, sql);
  });
  t.mock.method(StatementSync.prototype, "run", function (this: StatementSync, ...args: unknown[]) {
    sqliteAfterClose += 1;
    return Reflect.apply(runStatement, this, args) as ReturnType<typeof runStatement>;
  });
  release();
  for (let turn = 0; turn < 20; turn++) await flush();
  assert.equal(sqliteAfterClose, 0, "a late answer does not touch SQLite after close");
  const stopped = await discarded;
  assert.deepEqual(
    unhandled.map((error) => (error instanceof Error ? error.message : String(error))),
    [],
    "answering after close does not reject in the background",
  );
  assert.match(
    stopped instanceof Error ? stopped.message : String(stopped),
    /El kernel se está deteniendo/,
    "pump rejects because the kernel is stopping",
  );
  const restarted = new Store(path, { freeDiskFraction: () => 1 });
  t.after(() => restarted.close());
  let recovered = 0;
  restarted.flows.bind(async (_scope, _appId, method, _args, _actor, onInvocation) => {
    recovered += 1;
    onInvocation("again");
    return done(method, "again");
  });
  restarted.flows.recover();
  assert.equal(restarted.flows.show(org, markedRun).steps.find((step) => step.nodeId === "write")?.state, "unknown");
  assert.equal(restarted.flows.show(org, markedRun).state, "blocked");
  assert.equal(restarted.flows.show(org, plainRun).steps.find((step) => step.nodeId === "write")?.state, "ready");
  await restarted.flows.pump();
  assert.equal(recovered, 1, "recovery runs the unmarked step once and does not run the marked step");
  assert.equal(restarted.flows.show(org, plainRun).state, "done");
  await restarted.flows.pump();
  assert.equal(recovered, 1, "the unmarked step is not run again");
});

test("a background pump retries a failed candidate read and runs the step once reads work", async (t) => {
  const { store, db, org, workspace, app } = fixture(t);
  const local = app("Notas");
  const flow = store.flows.create(org, workspace.id, "Sigue", {
    version: 1,
    nodes: [
      { id: "start", kind: "trigger.manual" },
      { id: "write", kind: "app.invoke", appId: local.id, method: "put", arguments: [] },
    ],
    edges: [{ from: "start", to: "write" }],
  });
  await store.flows.enable(org, flow.id);
  const now = Date.now();
  const runId = randomUUID();
  db.prepare(
    `INSERT INTO flow_run (org_id, id, flow_id, version, workspace_id, state, input, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'active', 'null', ?, ?)`,
  ).run(org, runId, flow.id, flow.version, workspace.id, now, now);
  const insertStep = db.prepare(
    `INSERT INTO flow_step (org_id, id, run_id, node_id, position, state) VALUES (?, ?, ?, ?, ?, 'ready')`,
  );
  insertStep.run(org, randomUUID(), runId, "start", 0);
  insertStep.run(org, randomUUID(), runId, "write", 1);
  let ran = 0;
  store.flows.bind(async (_scope, _appId, method, _args, _actor, onInvocation) => {
    ran += 1;
    onInvocation(`inv-${method}`);
    return done(method, `inv-${method}`);
  });
  const ioerr = Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
  let refuse = true;
  let failures = 0;
  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    if (refuse && sql.includes("earlier.state NOT IN ('done', 'skipped')")) {
      failures += 1;
      throw ioerr;
    }
    return prepare.call(this, sql);
  });
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => {
    unhandled.push(error);
  };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  const logged = t.mock.method(console, "error", () => {});
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  store.flows.pumpInBackground();
  await flush();
  assert.deepEqual(unhandled, [], "a candidate read failure at startup is not an unhandled rejection");
  assert.equal(failures, 1);
  assert.equal(logged.mock.calls.length, 1, "the startup failure is logged once");
  assert.match(String(logged.mock.calls[0]?.arguments[0]), /No se pudo revisar las ejecuciones/);
  t.mock.timers.tick(SAVE_BACKOFF_MS[0]);
  await flush();
  assert.equal(failures, 2, "the backoff timer reads the candidates again");
  assert.deepEqual(unhandled, [], "a candidate read failure from the timer is not an unhandled rejection");
  assert.equal(logged.mock.calls.length, 2, "the timer failure is logged once");
  refuse = false;
  t.mock.timers.tick(SAVE_BACKOFF_MS[1]);
  for (let turn = 0; turn < 20 && store.flows.show(org, runId).state !== "done"; turn++) await flush();
  assert.equal(store.flows.show(org, runId).state, "done", "the run proceeds once reads work");
  assert.equal(ran, 1);
  assert.equal(failures, 2, "a successful read is not another failure");
  assert.equal(logged.mock.calls.length, 2, "a successful pump does not log again");
  assert.deepEqual(unhandled, []);
});

test("a start the database keeps refusing rejects the waiter after the backoff while the save retries", async (t) => {
  const { store, db, org, workspace, app } = fixture(t);
  const local = app("Notas");
  const other = app("Otra");
  const spec = (appId: string) => ({
    version: 1,
    nodes: [
      { id: "start", kind: "trigger.manual" as const },
      { id: "write", kind: "app.invoke" as const, appId, method: "put", arguments: [] as [] },
    ],
    edges: [{ from: "start" as const, to: "write" as const }],
  });
  const victim = store.flows.create(org, workspace.id, "Falla", spec(local.id));
  const control = store.flows.create(org, workspace.id, "Sigue", spec(other.id));
  await store.flows.enable(org, victim.id);
  await store.flows.enable(org, control.id);
  let victimCalls = 0;
  let controlCalls = 0;
  store.flows.bind(async (_scope, _appId, method, _args, actor, onInvocation) => {
    const invocationId = `inv-${method}`;
    onInvocation(invocationId);
    if (actor.kind === "flow" && actor.flowId === victim.id) victimCalls += 1;
    if (actor.kind === "flow" && actor.flowId === control.id) controlCalls += 1;
    return done(null, invocationId);
  });
  const ioerr = Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
  let victimStarts = 0;
  let failureWrites = 0;
  let controlRecovered = false;
  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    const statement = prepare.call(this, sql);
    const started = sql === "UPDATE flow_step SET state = 'started' WHERE org_id = ? AND id = ?";
    const settled = sql.includes("UPDATE flow_step SET state = ?, error = ?, output = ?");
    if (!started && !settled) return statement;
    const run = statement.run;
    const ownerOf = prepare.call(
      this,
      `SELECT r.flow_id AS flowId FROM flow_step s
       JOIN flow_run r ON r.org_id = s.org_id AND r.id = s.run_id WHERE s.id = ?`,
    );
    statement.run = (...args: unknown[]): ReturnType<typeof run> => {
      const stepId = started ? args[1] : args[4];
      const row = typeof stepId === "string" ? (ownerOf.get(stepId) as { flowId: string } | undefined) : undefined;
      if (row?.flowId === control.id && started && !controlRecovered) {
        controlRecovered = true;
        throw ioerr;
      }
      if (row?.flowId === victim.id && started) {
        victimStarts += 1;
        throw ioerr;
      }
      if (row?.flowId === victim.id && settled && args[0] === "failed") {
        failureWrites += 1;
        throw ioerr;
      }
      return Reflect.apply(run, statement, args);
    };
    return statement;
  });
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => {
    unhandled.push(error);
  };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  let victimError: unknown;
  let victimSettled = false;
  const victimRun = store.flows.run(org, victim.id, null).then(
    () => {
      victimSettled = true;
    },
    (error: unknown) => {
      victimSettled = true;
      victimError = error;
    },
  );
  const controlRun = store.flows.run(org, control.id, null);
  await flush();
  assert.equal(victimStarts, 1);
  t.mock.timers.tick(SAVE_BACKOFF_MS[0]);
  const finished = await controlRun;
  assert.equal(finished.state, "done", "control: writes that recover within the backoff finish the run");
  assert.equal(controlCalls, 1);
  assert.equal(victimSettled, false, "control: the refused run is still inside the backoff");
  for (const delay of SAVE_BACKOFF_MS.slice(1)) {
    t.mock.timers.tick(delay);
    await flush();
  }
  await flush();
  assert.equal(victimStarts, SAVE_BACKOFF_MS.length + 1);
  assert.equal(victimSettled, true, "the waiter rejects once the backoff is exhausted");
  assert.match(victimError instanceof Error ? victimError.message : String(victimError), /No se pudo guardar el paso/);
  assert.equal(victimCalls, 0, "the App is not invoked when the start cannot be recorded");
  const run = db.prepare("SELECT id, state FROM flow_run WHERE flow_id = ?").get(victim.id) as {
    id: string;
    state: string;
  };
  assert.equal(run.state, "active", "the run keeps its slot while the failure write is retried");
  const step = db.prepare("SELECT state FROM flow_step WHERE run_id = ? AND node_id = 'write'").get(run.id) as {
    state: string;
  };
  assert.equal(step.state, "ready");
  const writesBeforeRetry = failureWrites;
  t.mock.timers.tick(SAVE_BACKOFF_MS[0]);
  await flush();
  assert.ok(failureWrites > writesBeforeRetry, "the failure write keeps being retried after the waiter leaves");
  assert.deepEqual(unhandled, []);
  await victimRun;
});

test("an app error with the silence message fails a marked step, and a timeout stays unknown", async (t) => {
  const { store, db, org, workspace, app } = fixture(t);
  const local = app("Notas");
  const kernel = new Kernel(store, {
    container: () => ({
      runtime: "container",
      async spawn(_spec, guest) {
        return {
          exited: new Promise<ExitReason>(() => {}),
          invoke: async (invocation, method, args) => {
            if (method === "init") throw new GuestMethodNotFound();
            await guest.call(invocation, "NOTES", "put", args);
            if (method === "put") throw new GuestError("app_error", "La app no respondió.");
            throw new InvokeTimeout();
          },
          stop: async () => {},
        };
      },
      shutdown: async () => {},
    }),
  });
  store.flows.bind((scope, appId, method, args, actor, onInvocation) =>
    kernel.runForFlow(scope, appId, method, args, actor, onInvocation),
  );
  const spec = (method: string) => ({
    version: 1,
    nodes: [
      { id: "start", kind: "trigger.manual" as const },
      {
        id: "write",
        kind: "app.invoke" as const,
        appId: local.id,
        method,
        arguments: [{ constant: "k" }, { constant: "hola" }] as [{ constant: string }, { constant: string }],
      },
    ],
    edges: [{ from: "start" as const, to: "write" as const }],
  });
  try {
    const mistaken = store.flows.create(org, workspace.id, "Dice", spec("put"));
    const timed = store.flows.create(org, workspace.id, "Calla", spec("timeout"));
    await store.flows.enable(org, mistaken.id);
    await store.flows.enable(org, timed.id);
    const failed = await store.flows.run(org, mistaken.id, null);
    const failedStep = failed.steps.find((step) => step.nodeId === "write");
    assert.equal(failedStep?.state, "failed");
    assert.equal(
      db.prepare("SELECT effect_marker AS marker FROM flow_step WHERE id = ?").get(failedStep?.id)?.marker,
      1,
      "control: the kv write committed before the error",
    );
    const unknown = await store.flows.run(org, timed.id, null);
    const unknownStep = unknown.steps.find((step) => step.nodeId === "write");
    assert.equal(unknownStep?.state, "unknown", "control: a real invoke timeout with a marker stays unknown");
    assert.equal(
      db.prepare("SELECT effect_marker AS marker FROM flow_step WHERE id = ?").get(unknownStep?.id)?.marker,
      1,
    );
  } finally {
    await kernel.shutdown();
  }
});

test("a busy step retries on its timer while another run is still in flight", { timeout: 15_000 }, async (t) => {
  const { store, db, org, workspace, app } = fixture(t, () => Date.now(), { timers: true });
  const slowApp = app("Lenta");
  const busyApp = app("Ocupada");
  const spec = (appId: string) => ({
    version: 1,
    nodes: [
      { id: "start", kind: "trigger.manual" },
      { id: "work", kind: "app.invoke", appId, method: "put", arguments: [] as [] },
    ],
    edges: [{ from: "start", to: "work" }],
  });
  const slowFlow = store.flows.create(org, workspace.id, "Lenta", spec(slowApp.id));
  const busyFlow = store.flows.create(org, workspace.id, "Ocupada", spec(busyApp.id));
  await store.flows.enable(org, slowFlow.id);
  await store.flows.enable(org, busyFlow.id);
  const plant = (flow: { id: string; version: number }) => {
    const runId = randomUUID();
    const now = Date.now();
    db.prepare(
      `INSERT INTO flow_run (org_id, id, flow_id, version, workspace_id, state, input, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'active', 'null', ?, ?)`,
    ).run(org, runId, flow.id, flow.version, workspace.id, now, now);
    const step = db.prepare(
      `INSERT INTO flow_step (org_id, id, run_id, node_id, position, state) VALUES (?, ?, ?, ?, ?, 'ready')`,
    );
    step.run(org, randomUUID(), runId, "start", 0);
    step.run(org, randomUUID(), runId, "work", 1);
    return runId;
  };
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const scenario = async (withSlow: boolean) => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    let busyCalls = 0;
    let busyAt = 0;
    let retriedAt = 0;
    let slowHeld = false;
    store.flows.bind(async (_scope, _appId, _method, _args, actor, onInvocation) => {
      const invocationId = `inv-${withSlow ? "pair" : "solo"}-${calls}`;
      calls += 1;
      onInvocation(invocationId);
      if (actor.kind === "flow" && actor.flowId === slowFlow.id) {
        slowHeld = true;
        await gate;
        slowHeld = false;
        return done(null, invocationId);
      }
      busyCalls += 1;
      if (busyCalls === 1) {
        busyAt = Date.now();
        return { status: "busy" };
      }
      retriedAt = Date.now();
      return done(null, invocationId);
    });
    const busyRun = plant(busyFlow);
    const slowRun = withSlow ? plant(slowFlow) : undefined;
    store.flows.pumpInBackground();
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    for (let turn = 0; turn < 40 && (busyCalls < 1 || (withSlow && !slowHeld)); turn += 1) await flush();
    assert.equal(busyCalls, 1, withSlow ? "the busy step has backed off" : "control: the busy step has backed off");
    if (withSlow) assert.equal(slowHeld, true, "the other run is in flight");
    const deadline = Date.now() + 2_500;
    while (busyCalls < 2 && Date.now() < deadline) await pause(20);
    const gap = (retriedAt === 0 ? Date.now() : retriedAt) - busyAt;
    try {
      const label = withSlow
        ? "the busy step retries while the other run is still in flight"
        : "control: the busy step retries on its timer";
      assert.equal(busyCalls, 2, label);
      if (withSlow) assert.equal(slowHeld, true, "the other run has not finished");
      assert.ok(gap >= BUSY_BACKOFF_MS[0] - 100 && gap < 2_500, `${label}; the retry waited ${gap}ms`);
    } finally {
      release();
    }
    const pending = [busyRun, slowRun].filter((id) => id !== undefined);
    for (let turn = 0; turn < 150 && pending.some((id) => store.flows.show(org, id).state === "active"); turn += 1) {
      await pause(20);
    }
    for (const id of pending) assert.equal(store.flows.show(org, id).state, "done");
    for (let turn = 0; turn < 10; turn += 1) await flush();
    return gap;
  };
  const alone = await scenario(false);
  const paired = await scenario(true);
  assert.ok(Math.abs(alone - paired) < 1_500, `control: alone ${alone}ms, alongside the slow run ${paired}ms`);
});

test("a candidate read that fails after a busy retry still arms the next retry while another run is in flight", {
  timeout: 20_000,
}, async (t) => {
  const { store, db, org, workspace, app } = fixture(t, () => Date.now(), { timers: true });
  const slowApp = app("Lenta");
  const busyApp = app("Ocupada");
  const spec = (appId: string) => ({
    version: 1,
    nodes: [
      { id: "start", kind: "trigger.manual" },
      { id: "work", kind: "app.invoke", appId, method: "put", arguments: [] as [] },
    ],
    edges: [{ from: "start", to: "work" }],
  });
  const slowFlow = store.flows.create(org, workspace.id, "Lenta", spec(slowApp.id));
  const busyFlow = store.flows.create(org, workspace.id, "Ocupada", spec(busyApp.id));
  await store.flows.enable(org, slowFlow.id);
  await store.flows.enable(org, busyFlow.id);
  const plant = (flow: { id: string; version: number }) => {
    const runId = randomUUID();
    const now = Date.now();
    db.prepare(
      `INSERT INTO flow_run (org_id, id, flow_id, version, workspace_id, state, input, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'active', 'null', ?, ?)`,
    ).run(org, runId, flow.id, flow.version, workspace.id, now, now);
    const step = db.prepare(
      `INSERT INTO flow_step (org_id, id, run_id, node_id, position, state) VALUES (?, ?, ?, ?, ?, 'ready')`,
    );
    step.run(org, randomUUID(), runId, "start", 0);
    step.run(org, randomUUID(), runId, "work", 1);
    return runId;
  };
  const ioerr = Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
  let refuseNext = false;
  let refused = 0;
  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    if (refuseNext && sql.includes("earlier.state NOT IN ('done', 'skipped')")) {
      refuseNext = false;
      refused += 1;
      throw ioerr;
    }
    return prepare.call(this, sql);
  });
  t.mock.method(console, "error", () => {});
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => {
    unhandled.push(error);
  };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let busyCalls = 0;
  let calls = 0;
  let slowHeld = false;
  store.flows.bind(async (_scope, _appId, _method, _args, actor, onInvocation) => {
    const invocationId = `inv-${calls}`;
    calls += 1;
    onInvocation(invocationId);
    if (actor.kind === "flow" && actor.flowId === slowFlow.id) {
      slowHeld = true;
      await gate;
      slowHeld = false;
      return done(null, invocationId);
    }
    busyCalls += 1;
    if (busyCalls === 1) return { status: "busy" };
    if (busyCalls === 2) {
      // The scan that follows this second `busy` meets one transient read failure.
      refuseNext = true;
      return { status: "busy" };
    }
    return done(null, invocationId);
  });
  const busyRun = plant(busyFlow);
  const slowRun = plant(slowFlow);
  store.flows.pumpInBackground();
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const deadline = Date.now() + 8_000;
  while (busyCalls < 3 && Date.now() < deadline) await pause(20);
  try {
    assert.equal(refused, 1, "the scan after the second busy failed once");
    assert.equal(busyCalls, 3, "the busy step retries again after the failed read");
    assert.equal(slowHeld, true, "the other run is still in flight");
    assert.deepEqual(unhandled, []);
  } finally {
    release();
  }
  for (
    let turn = 0;
    turn < 150 && [busyRun, slowRun].some((id) => store.flows.show(org, id).state === "active");
    turn += 1
  ) {
    await pause(20);
  }
  assert.equal(store.flows.show(org, busyRun).state, "done");
  assert.equal(store.flows.show(org, slowRun).state, "done");
});

test("enabling a flow again resolves after a background run exhausted its save backoff", async (t) => {
  const { store, db, org, workspace, app } = fixture(t);
  const local = app("Notas");
  const flow = store.flows.create(org, workspace.id, "Fondo", {
    version: 1,
    nodes: [
      { id: "start", kind: "trigger.manual" },
      { id: "write", kind: "app.invoke", appId: local.id, method: "put", arguments: [] as [] },
    ],
    edges: [{ from: "start", to: "write" }],
  });
  await store.flows.enable(org, flow.id);
  let invokes = 0;
  store.flows.bind(async (_scope, _appId, method, _args, _actor, onInvocation) => {
    invokes += 1;
    const invocationId = `inv-${method}`;
    onInvocation(invocationId);
    return done(null, invocationId);
  });
  const runId = randomUUID();
  const now = Date.now();
  db.prepare(
    `INSERT INTO flow_run (org_id, id, flow_id, version, workspace_id, state, input, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'active', 'null', ?, ?)`,
  ).run(org, runId, flow.id, flow.version, workspace.id, now, now);
  const step = db.prepare(
    `INSERT INTO flow_step (org_id, id, run_id, node_id, position, state) VALUES (?, ?, ?, ?, ?, 'ready')`,
  );
  step.run(org, randomUUID(), runId, "start", 0);
  step.run(org, randomUUID(), runId, "write", 1);
  const prepare = DatabaseSync.prototype.prepare;
  let recover = false;
  let starts = 0;
  let failureWrites = 0;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    const statement = prepare.call(this, sql);
    const started = sql === "UPDATE flow_step SET state = 'started' WHERE org_id = ? AND id = ?";
    const settled = sql.includes("UPDATE flow_step SET state = ?, error = ?, output = ?");
    if (!started && !settled) return statement;
    const run = statement.run;
    const ownerOf = prepare.call(
      this,
      `SELECT r.flow_id AS flowId FROM flow_step s
       JOIN flow_run r ON r.org_id = s.org_id AND r.id = s.run_id WHERE s.id = ?`,
    );
    statement.run = (...args: unknown[]): ReturnType<typeof run> => {
      if (recover) return Reflect.apply(run, statement, args);
      const stepId = started ? args[1] : args[4];
      const row = typeof stepId === "string" ? (ownerOf.get(stepId) as { flowId: string } | undefined) : undefined;
      if (row?.flowId !== flow.id) return Reflect.apply(run, statement, args);
      if (started) {
        starts += 1;
        throw new Error("sqlite refuses");
      }
      if (args[0] === "failed") {
        failureWrites += 1;
        throw new Error("sqlite refuses");
      }
      return Reflect.apply(run, statement, args);
    };
    return statement;
  });
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => {
    unhandled.push(error);
  };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  store.flows.pumpInBackground();
  await flush();
  assert.equal(starts, 1);
  for (const delay of SAVE_BACKOFF_MS) {
    t.mock.timers.tick(delay);
    await flush();
  }
  await flush();
  assert.equal(starts, SAVE_BACKOFF_MS.length + 1, "the background run exhausts the save backoff");
  assert.equal(failureWrites, 1, "the failure write is still outstanding");
  assert.equal(store.flows.show(org, runId).state, "active");
  assert.equal(invokes, 0, "the App is not invoked when the start cannot be recorded");
  recover = true;
  store.flows.disable(org, flow.id);
  assert.equal(store.flows.show(org, runId).state, "paused");
  const enabling = store.flows.enable(org, flow.id).then(
    () => undefined,
    (error: unknown) => error,
  );
  for (let turn = 0; turn < 40 && store.flows.show(org, runId).state !== "done"; turn += 1) await flush();
  assert.equal(store.flows.show(org, runId).state, "done", "the resumed run completes");
  assert.equal(await enabling, undefined, "enable resolves");
  assert.equal(invokes, 1);
  assert.deepEqual(unhandled, []);
});

test("a paused run starts after a candidate read fails once a failure write frees its slot", async (t) => {
  const { store, db, org, workspace, app } = fixture(t);
  const local = app("Notas");
  const following = app("Sigue");
  const spec = (appId: string) => ({
    version: 1,
    nodes: [
      { id: "start", kind: "trigger.manual" },
      { id: "write", kind: "app.invoke", appId, method: "put", arguments: [] as [] },
    ],
    edges: [{ from: "start", to: "write" }],
  });
  const failing = store.flows.create(org, workspace.id, "Falla", spec(local.id));
  const waiting = store.flows.create(org, workspace.id, "Espera", spec(following.id));
  await store.flows.enable(org, failing.id);
  await store.flows.enable(org, waiting.id);
  let failingInvokes = 0;
  let resumedInvokes = 0;
  store.flows.bind(async (_scope, _appId, method, _args, actor, onInvocation) => {
    const invocationId = `inv-${failingInvokes + resumedInvokes + 1}`;
    onInvocation(invocationId);
    if (actor.kind === "flow" && actor.flowId === failing.id) failingInvokes += 1;
    if (actor.kind === "flow" && actor.flowId === waiting.id) resumedInvokes += 1;
    return done({ method }, invocationId);
  });
  const failingRunId = randomUUID();
  const waitingRunId = randomUUID();
  const now = Date.now();
  const insertRun = db.prepare(
    `INSERT INTO flow_run (org_id, id, flow_id, version, workspace_id, state, input, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'null', ?, ?)`,
  );
  insertRun.run(org, failingRunId, failing.id, failing.version, workspace.id, "active", now, now);
  insertRun.run(org, waitingRunId, waiting.id, waiting.version, workspace.id, "paused", now + 1, now + 1);
  const insertStep = db.prepare(
    `INSERT INTO flow_step (org_id, id, run_id, node_id, position, state) VALUES (?, ?, ?, ?, ?, 'ready')`,
  );
  for (const runId of [failingRunId, waitingRunId]) {
    insertStep.run(org, randomUUID(), runId, "start", 0);
    insertStep.run(org, randomUUID(), runId, "write", 1);
  }
  const prepare = DatabaseSync.prototype.prepare;
  const ioerr = Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
  let recover = false;
  let failNextRead = false;
  let starts = 0;
  let failureWrites = 0;
  let readFailures = 0;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    if (failNextRead && sql.includes("earlier.state NOT IN ('done', 'skipped')")) {
      failNextRead = false;
      readFailures += 1;
      throw ioerr;
    }
    const statement = prepare.call(this, sql);
    const started = sql === "UPDATE flow_step SET state = 'started' WHERE org_id = ? AND id = ?";
    const settled = sql.includes("UPDATE flow_step SET state = ?, error = ?, output = ?");
    if (!started && !settled) return statement;
    const run = statement.run;
    const ownerOf = prepare.call(
      this,
      `SELECT r.flow_id AS flowId FROM flow_step s
       JOIN flow_run r ON r.org_id = s.org_id AND r.id = s.run_id WHERE s.id = ?`,
    );
    statement.run = (...args: unknown[]): ReturnType<typeof run> => {
      if (recover) return Reflect.apply(run, statement, args);
      const stepId = started ? args[1] : args[4];
      const row = typeof stepId === "string" ? (ownerOf.get(stepId) as { flowId: string } | undefined) : undefined;
      if (row?.flowId !== failing.id) return Reflect.apply(run, statement, args);
      if (started) {
        starts += 1;
        throw new Error("sqlite refuses");
      }
      if (args[0] === "failed") {
        failureWrites += 1;
        throw new Error("sqlite refuses");
      }
      return Reflect.apply(run, statement, args);
    };
    return statement;
  });
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => {
    unhandled.push(error);
  };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  t.mock.method(console, "error", () => {});
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  store.flows.pumpInBackground();
  await flush();
  for (const delay of SAVE_BACKOFF_MS) {
    t.mock.timers.tick(delay);
    await flush();
  }
  await flush();
  assert.equal(starts, SAVE_BACKOFF_MS.length + 1);
  assert.equal(failureWrites, 1, "the failure write is waiting to be retried");
  assert.equal(store.flows.show(org, failingRunId).state, "active");
  assert.equal(store.flows.show(org, waitingRunId).state, "paused");
  assert.equal(failingInvokes, 0, "the App is not invoked to record the failure");
  recover = true;
  failNextRead = true;
  t.mock.timers.tick(SAVE_BACKOFF_MS[0]);
  await flush();
  assert.equal(readFailures, 1, "the scan after the failure write fails once");
  assert.equal(store.flows.show(org, failingRunId).state, "failed", "the terminal write landed");
  assert.equal(store.flows.show(org, waitingRunId).state, "active", "the freed slot activates the paused run");
  assert.equal(resumedInvokes, 0, "the failed scan does not start the run");
  t.mock.timers.tick(SAVE_BACKOFF_MS[0]);
  for (let turn = 0; turn < 40 && store.flows.show(org, waitingRunId).state !== "done"; turn += 1) await flush();
  assert.equal(resumedInvokes, 1, "the paused run starts after the read is retried");
  assert.equal(store.flows.show(org, waitingRunId).state, "done");
  assert.equal(failingInvokes, 0);
  assert.equal(readFailures, 1, "the retrying scan reads successfully");
  assert.deepEqual(unhandled, []);
});

type TestTrigger =
  | { kind: "trigger.schedule"; cron: string }
  | { kind: "trigger.change"; watch: { kind: "kv"; resourceId: string; keys: string[] } }
  | { kind: "trigger.change"; watch: { kind: "sqlite"; appId: string; tables: string[] } };

const triggered = (trigger: TestTrigger, appId?: string) => ({
  version: 1,
  nodes: [
    { id: "start", ...trigger },
    ...(appId
      ? [{ id: "target", kind: "app.invoke", appId, method: "receive", arguments: [{ source: "input", pointer: "" }] }]
      : []),
  ],
  edges: appId ? [{ from: "start", to: "target" }] : [],
});

test("a schedule uses distinct UTC minutes across restart and skips older missed times", async (t) => {
  let now = Date.UTC(2026, 0, 1);
  const { store, org, workspace, app, path, db, stop } = fixture(t, () => now);
  const target = app("Destino");
  const flow = store.flows.create(
    org,
    workspace.id,
    "Cada minuto",
    triggered({ kind: "trigger.schedule", cron: "* * * * *" }, target.id),
  );
  await store.flows.enable(org, flow.id);
  now += 59_999;
  await store.flows.pump();
  assert.equal(store.flows.runs(org, flow.id).length, 0);
  now += 1;
  await store.flows.pump();
  assert.equal(store.flows.runs(org, flow.id).length, 1);

  await stop();
  const restarted = new Store(path, { freeDiskFraction: () => 1, clock: () => now });
  t.after(() => restarted.close());
  restarted.flows.bind(async () => done(null, "scheduled"));
  restarted.flows.recover();
  await restarted.flows.pump();
  assert.equal(restarted.flows.runs(org, flow.id).length, 1);
  now += 3 * 60_000;
  await restarted.flows.pump();
  assert.equal(restarted.flows.runs(org, flow.id).length, 2);
  assert.deepEqual(
    db
      .prepare("SELECT scheduled_at FROM flow_run ORDER BY scheduled_at")
      .all()
      .map((row) => row.scheduled_at),
    [now - 3 * 60_000, now],
  );
  assert.throws(() => db.prepare("UPDATE flow_run SET scheduled_at = ?").run(now), /UNIQUE/);
  assert.equal(restarted.listAudit(org, { kind: "flow.schedule.skipped" }).length, 1);
  restarted.flows.disable(org, flow.id);
  now += 3 * 60_000;
  await restarted.flows.pump();
  await restarted.flows.enable(org, flow.id);
  await restarted.flows.pump();
  assert.equal(restarted.flows.runs(org, flow.id).length, 2);
  now += 60_000;
  await restarted.flows.pump();
  assert.equal(restarted.flows.runs(org, flow.id).length, 3);
});

test("a kv trigger coalesces owner writes, ignores other keys and flow and lifecycle writes, and passes only the count", async (t) => {
  const { store, org, workspace, otherWorkspace, app, calls, member, db } = fixture(t);
  const source = app("Fuente");
  const target = app("Destino");
  const resource = store.createResource(org, workspace.id, "kv");
  const foreign = store.createResource(org, otherWorkspace.id, "kv");
  store.createGrant(org, source.id, resource.id, "WATCHED", ["put"]);
  let processId = store.startProcess(org, source.id).process.id;
  assert.throws(
    () =>
      store.flows.create(
        org,
        workspace.id,
        "Ajeno",
        triggered(
          { kind: "trigger.change", watch: { kind: "kv", resourceId: foreign.id, keys: ["secret item"] } },
          target.id,
        ),
      ),
    StoreInputError,
  );
  const changeSpec = triggered(
    { kind: "trigger.change", watch: { kind: "kv", resourceId: resource.id, keys: ["secret item"] } },
    target.id,
  );
  const flow = store.flows.create(org, workspace.id, "Cambio", changeSpec);
  assert.throws(() => store.flows.create(member, workspace.id, "Cambio", changeSpec), StoreInputError);
  const put = async (key: string, actor?: Parameters<Store["dispatch"]>[5]) =>
    assert.equal((await store.dispatch(org, processId, "WATCHED", "put", [key, true], actor)).status, "done");
  await put("secret item");
  await store.flows.enable(org, flow.id);
  assert.equal(triggerCursor(db, flow.id), store.auditCheckpoint(org)?.sequence);
  await assert.rejects(store.flows.run(org, flow.id, { count: 100 }), /disparador manual/);
  await put("other");
  await put("secret item", { kind: "flow", flowId: "other", version: 1, runId: "r", stepId: "s" });
  await put("secret item", { kind: "lifecycle" });
  store.createGrant(org, source.id, resource.id, "ANOTHER", ["get"]);
  store.endProcess(org, processId, "stopped");
  processId = store.startProcess(org, source.id).process.id;
  await store.flows.pump();
  assert.equal(store.flows.runs(org, flow.id).length, 0);
  await put("secret item");
  await put("secret item");
  await store.flows.pump();
  const [run] = store.flows.runs(org, flow.id);
  assert.ok(run);
  assert.deepEqual(
    calls.map((call) => call.args),
    [[{ count: 2 }]],
  );
  assert.deepEqual(store.flows.show(org, run.id).input, { count: 2 });
  assert.equal(JSON.stringify(store.listAudit(org)).includes("secret item"), false);
  store.flows.disable(org, flow.id);
  await put("secret item");
  await store.flows.pump();
  assert.equal(store.flows.runs(org, flow.id).length, 1);
  await store.flows.enable(org, flow.id);
  assert.equal(triggerCursor(db, flow.id), store.auditCheckpoint(org)?.sequence);
  await store.flows.pump();
  assert.equal(store.flows.runs(org, flow.id).length, 1);
});

function watchKey(f: ReturnType<typeof fixture>, appId: string, approval: "auto" | "manual" = "auto") {
  const { store, org, workspace } = f;
  const resource = store.createResource(org, workspace.id, "kv");
  store.createGrant(org, appId, resource.id, "WATCH", ["put"], approval);
  const processId = store.startProcess(org, appId).process.id;
  const trigger: TestTrigger = { kind: "trigger.change", watch: { kind: "kv", resourceId: resource.id, keys: ["k"] } };
  return { trigger, resource, processId, put: () => store.dispatch(org, processId, "WATCH", "put", ["k", true]) };
}

function triggerCursor(db: DatabaseSync, flowId: string) {
  return db.prepare("SELECT cursor FROM flow_trigger WHERE flow_id = ?").get(flowId)?.cursor;
}

test("flow_busy preserves a change cursor and permanently skips the due schedule", async (t) => {
  let now = Date.UTC(2026, 0, 1);
  const f = fixture(t, () => now);
  const { store, org, workspace, db, app } = f;
  const watched = watchKey(f, app("Fuente").id);
  const change = store.flows.create(org, workspace.id, "Cambios", triggered(watched.trigger));
  const schedule = store.flows.create(
    org,
    workspace.id,
    "Hora",
    triggered({ kind: "trigger.schedule", cron: "* * * * *" }),
  );
  await store.flows.enable(org, change.id);
  await store.flows.enable(org, schedule.id);
  const cursor = triggerCursor(db, change.id);
  assert.equal((await watched.put()).status, "done");
  const insert = db.prepare(
    `INSERT INTO flow_run (org_id, id, flow_id, version, workspace_id, state, input, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'active', 'null', ?, ?)`,
  );
  for (let index = 0; index < MAX_IN_FLIGHT; index++) {
    insert.run(org, `occupant-${index}`, schedule.id, schedule.version, workspace.id, now, now);
  }
  now += 60_000;
  await store.flows.pump();
  assert.equal(triggerCursor(db, change.id), cursor);
  assert.equal(store.flows.runs(org, change.id).length, 0);
  const [skip] = store.listAudit(org, { kind: "flow.schedule.skipped" });
  assert.deepEqual(skip?.detail, {
    version: 1,
    reason: "flow_busy",
    count: 1,
    scheduledAt: new Date(now).toISOString(),
  });

  db.prepare("DELETE FROM flow_run WHERE id LIKE 'occupant-%'").run();
  await store.flows.pump();
  assert.equal(store.flows.runs(org, change.id).length, 1);
  assert.equal(store.flows.runs(org, schedule.id).length, 0);
  now += 60_000;
  await store.flows.pump();
  assert.equal(store.flows.runs(org, schedule.id).length, 1);
});

test("a queued change run holds its cursor and a failed cursor save rolls back the enqueue", async (t) => {
  const f = fixture(t);
  const { store, org, workspace, db, app } = f;
  const watched = watchKey(f, app("Fuente").id);
  const flow = store.flows.create(org, workspace.id, "Cambios", triggered(watched.trigger));
  await store.flows.enable(org, flow.id);
  const first = triggerCursor(db, flow.id);
  assert.equal((await watched.put()).status, "done");
  db.exec(`CREATE TRIGGER reject_cursor BEFORE UPDATE ON flow_trigger
    BEGIN SELECT RAISE(ABORT, 'cursor save refused'); END`);
  await assert.rejects(store.flows.pump(), /cursor save refused/);
  assert.equal(triggerCursor(db, flow.id), first);
  assert.equal(store.flows.runs(org, flow.id).length, 0);
  db.exec("DROP TRIGGER reject_cursor");

  let refuse = true;
  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    if (refuse && sql.includes("earlier.state NOT IN ('done', 'skipped')")) throw new Error("candidate read refused");
    return prepare.call(this, sql);
  });
  await assert.rejects(store.flows.pump(), /candidate read refused/);
  const queuedAt = triggerCursor(db, flow.id);
  assert.notEqual(queuedAt, first);
  assert.equal((await watched.put()).status, "done");
  assert.equal((await watched.put()).status, "done");
  await assert.rejects(store.flows.pump(), /candidate read refused/);
  assert.equal(triggerCursor(db, flow.id), queuedAt);
  const [queued] = store.flows.runs(org, flow.id);
  assert.ok(queued);
  assert.equal(store.flows.runs(org, flow.id).length, 1);
  assert.deepEqual(store.flows.show(org, queued.id).input, { count: 1 });
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO flow_run (org_id, id, flow_id, version, workspace_id, state, input, created_at, updated_at, change_pending)
     VALUES (?, ?, ?, ?, ?, 'active', 'null', 0, 0, 1)`,
        )
        .run(org, randomUUID(), flow.id, flow.version, workspace.id),
    /UNIQUE/,
  );
  refuse = false;
  await store.flows.pump();
  await store.flows.pump();
  const runs = store.flows.runs(org, flow.id);
  assert.equal(runs.length, 2);
  const next = runs.find((run) => run.id !== queued.id);
  assert.ok(next);
  assert.deepEqual(store.flows.show(org, next.id).input, { count: 2 });
});

test("a restart resumes a change cursor and reports a gap before consuming the retained write", async (t) => {
  const f = fixture(t);
  const { store, org, workspace, db, app, path, stop } = f;
  const watched = watchKey(f, app("Fuente").id);
  const flow = store.flows.create(org, workspace.id, "Cambios", triggered(watched.trigger));
  await store.flows.enable(org, flow.id);
  assert.equal((await watched.put()).status, "done");
  const removed = store.pruneAudit(org, Date.now() + 366 * 86_400_000);
  assert.ok(removed.removed > 0);
  assert.equal((await watched.put()).status, "done");
  const before = triggerCursor(db, flow.id);
  const head = store.auditCheckpoint(org)?.sequence;
  await stop();
  const restarted = new Store(path, { freeDiskFraction: () => 1, clock: Date.now });
  t.after(() => restarted.close());
  await restarted.recoverActions();
  restarted.flows.recover();
  await restarted.flows.pump();
  const [run] = restarted.flows.runs(org, flow.id);
  assert.ok(run);
  assert.deepEqual(restarted.flows.show(org, run.id).input, { count: 1 });
  assert.equal(triggerCursor(db, flow.id), head);
  const [gap] = restarted.listAudit(org, { kind: "flow.trigger.gap" });
  assert.equal(gap?.subjectId, flow.id);
  assert.ok(gap?.detail && typeof gap.detail === "object" && "after" in gap.detail);
  assert.equal(gap.detail.after, before);
  await restarted.flows.pump();
  assert.equal(restarted.flows.runs(org, flow.id).length, 1);
  assert.equal(restarted.listAudit(org, { kind: "flow.trigger.gap" }).length, 1);
  assert.ok(restarted.verifyAudit(org).verified > 0);
});

test("orphan reconciliation preserves the actor and only a person orphan starts a flow on two restarts", async (t) => {
  const { store, org, workspace, db, app, path, stop } = fixture(t);
  const source = app("Fuente");
  const target = app("Destino");
  const processId = store.startProcess(org, source.id).process.id;
  const resource = store.createResource(org, workspace.id, "sqlite");
  store.createGrant(org, source.id, resource.id, "DB", ["exec"]);
  const flow = store.flows.create(
    org,
    workspace.id,
    "Tabla",
    triggered(
      {
        kind: "trigger.change",
        watch: { kind: "sqlite", appId: source.id, tables: ["NoTeS"] },
      },
      target.id,
    ),
  );
  await store.flows.enable(org, flow.id);
  const audit = new Audit(db);
  audit.append(
    org,
    "capability.effect.start",
    processId,
    {
      callId: "owner-call",
      binding: "DB",
      method: "exec",
      actor: { kind: "person", userId: "local-owner", level: "owner" },
    },
    "local-owner",
  );
  audit.append(
    org,
    "capability.effect.start",
    processId,
    { callId: "init-call", binding: "DB", method: "exec", actor: { kind: "lifecycle" } },
    "kernel",
  );
  await stop();
  for (let restart = 0; restart < 2; restart++) {
    const running = new Store(path, { freeDiskFraction: () => 1, clock: Date.now });
    try {
      running.flows.bind(async () => done(null, "recovered"));
      await running.recoverActions();
      running.flows.recover();
      await running.flows.pump();
      const [run, extra] = running.flows.runs(org, flow.id);
      assert.ok(run);
      assert.equal(extra, undefined);
      assert.deepEqual(running.flows.show(org, run.id).input, { count: 1 });
      const events = running.listAudit(org, { kind: "capability.call" });
      assert.equal(events.length, 2);
      assert.deepEqual(
        events.map((event) => [event.actorId, event.detail]),
        [
          [
            "local-owner",
            {
              binding: "DB",
              method: "exec",
              status: "unknown",
              callId: "owner-call",
              writeSet: { orgId: org, appId: source.id, entries: [{ kind: "app" }] },
              code: "sql_worker",
              actor: { kind: "person", userId: "local-owner", level: "owner" },
            },
          ],
          [
            "kernel",
            {
              binding: "DB",
              method: "exec",
              status: "unknown",
              callId: "init-call",
              writeSet: { orgId: org, appId: source.id, entries: [{ kind: "app" }] },
              lifecycle: true,
              code: "sql_worker",
              actor: { kind: "lifecycle" },
            },
          ],
        ],
      );
    } finally {
      await running.close();
    }
  }
});

test("SQLite trigger tables use authorizer canonicalization and watch links carry App requirements", async (t) => {
  const { store, org, workspace, db, app, calls } = fixture(t);
  const source = app("Fuente");
  const target = app("Destino");
  const resource = store.createResource(org, workspace.id, "sqlite");
  store.createGrant(org, source.id, resource.id, "DB", ["exec"]);
  const processId = store.startProcess(org, source.id).process.id;
  const sql = async (statement: string) => {
    assert.equal((await store.dispatch(org, processId, "DB", "exec", [statement])).status, "done");
  };
  await sql("CREATE TABLE Notes (n)");
  await sql("CREATE TABLE Other (n)");
  const requirement = mcpSource({ sourceId: "note", sourceKey: "key", credentialRef: "AGOS_NOTES", label: "Notas" });
  recordRequirements(db, org, { kind: "app", id: source.id }, [requirement]);
  const flow = store.flows.create(
    org,
    workspace.id,
    "Tabla",
    triggered(
      {
        kind: "trigger.change",
        watch: { kind: "sqlite", appId: source.id, tables: ["nOtEs"] },
      },
      target.id,
    ),
  );
  const saved = db.prepare("SELECT spec FROM flow_version WHERE flow_id = ?").get(flow.id)?.spec;
  assert.ok(typeof saved === "string" && saved.includes('"tables":["notes"]'));
  assert.deepEqual(effectiveRequirements(db, org, target.id), []);
  await store.flows.enable(org, flow.id);
  assert.deepEqual(effectiveRequirements(db, org, target.id), [requirement]);
  await sql("INSERT INTO Other VALUES (1)");
  await store.flows.pump();
  assert.equal(calls.length, 0);
  await sql("INSERT INTO NOTES VALUES (1)");
  await store.flows.pump();
  assert.deepEqual(
    calls.map((call) => call.args),
    [[{ count: 1 }]],
  );
});

test("an applied kv action starts the watch and a later write grant grows downstream requirements", async (t) => {
  const f = fixture(t);
  const { store, org, workspace, db, app, calls } = f;
  const source = app("Fuente");
  const target = app("Destino");
  const watched = watchKey(f, source.id, "manual");
  const flow = store.flows.create(org, workspace.id, "Cambios", triggered(watched.trigger, target.id));
  await store.flows.enable(org, flow.id);
  const request = await watched.put();
  assert.equal(request.status, "pending");
  await store.flows.pump();
  assert.equal(calls.length, 0);
  assert.equal((await store.decideAction(org, request.actionId, "approve")).state, "applied");
  await store.flows.pump();
  assert.deepEqual(
    calls.map((call) => call.args),
    [[{ count: 1 }]],
  );
  const requirement = mcpSource({ sourceId: "note", sourceKey: "key", credentialRef: "AGOS_NOTES", label: "Notas" });
  const futureWriter = app("Escritora");
  recordRequirements(db, org, { kind: "app", id: futureWriter.id }, [requirement]);
  assert.deepEqual(effectiveRequirements(db, org, target.id), []);
  store.createGrant(org, futureWriter.id, watched.resource.id, "SHARED", ["put"]);
  assert.deepEqual(effectiveRequirements(db, org, target.id), [requirement]);
  assert.equal(db.prepare("SELECT requirement_version FROM app WHERE id = ?").get(target.id)?.requirement_version, 1);
  store.flows.disable(org, flow.id);
  assert.deepEqual(effectiveRequirements(db, org, target.id), [requirement]);
});

test("a trigger audit read failure retries with backoff, preserves its cursor and cancels on close", async (t) => {
  const f = fixture(t, Date.now, { timers: true });
  const { store, org, workspace, db, app, calls, stop } = f;
  const source = app("Fuente");
  const watched = watchKey(f, source.id);
  const flow = store.flows.create(org, workspace.id, "Cambios", triggered(watched.trigger, source.id));
  await store.flows.enable(org, flow.id);
  assert.equal((await watched.put()).status, "done");
  const cursor = triggerCursor(db, flow.id);
  const prepare = DatabaseSync.prototype.prepare;
  let reads = 0;
  let refuse = true;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    if (sql.includes("AS writeSet FROM audit_event")) {
      reads++;
      if (refuse) throw new Error("audit read refused");
    }
    return prepare.call(this, sql);
  });
  const unhandled: unknown[] = [];
  const capture = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", capture);
  t.after(() => process.off("unhandledRejection", capture));
  const logs = t.mock.method(console, "error", () => {});
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  store.flows.pumpInBackground();
  await flush();
  assert.equal(reads, 1);
  assert.equal(triggerCursor(db, flow.id), cursor);
  t.mock.timers.tick(SAVE_BACKOFF_MS[0]);
  await flush();
  assert.equal(reads, 2);
  assert.equal(triggerCursor(db, flow.id), cursor);
  t.mock.timers.tick(SAVE_BACKOFF_MS[1] - 1);
  await flush();
  assert.equal(reads, 2);
  refuse = false;
  t.mock.timers.tick(1);
  await flush();
  assert.equal(reads, 3);
  assert.equal(logs.mock.calls.length, 2);
  assert.deepEqual(
    calls.map((call) => call.args),
    [[{ count: 1 }]],
  );
  assert.equal((await watched.put()).status, "done");
  await stop();
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(reads, 3);
  assert.deepEqual(unhandled, []);
});

test("a watched write committed immediately before SIGKILL starts one run after restart", {
  timeout: 10_000,
}, async (t) => {
  const f = fixture(t);
  const { store, org, workspace, path, stop, app } = f;
  const watched = watchKey(f, app("Fuente").id);
  const flow = store.flows.create(org, workspace.id, "Cambios", triggered(watched.trigger));
  await store.flows.enable(org, flow.id);
  await stop();
  const source = `
    import { Store } from ${JSON.stringify(new URL("./store.ts", import.meta.url).href)};
    import assert from "node:assert/strict";
    const [path, org, processId] = process.argv.slice(1);
    const store = new Store(path, { freeDiskFraction: () => 1 });
    assert.equal((await store.dispatch(org, processId, "WATCH", "put", ["k", true])).status, "done");
    process.send("committed");
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", source, path, org, watched.processId], {
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const exit = once(child, "exit");
  t.after(() => child.kill("SIGKILL"));
  await Promise.race([
    once(child, "message"),
    exit.then(([code, signal]) => {
      throw new Error(`Exited before commit: ${code ?? signal}.`);
    }),
  ]);
  child.kill("SIGKILL");
  assert.deepEqual(await exit, [null, "SIGKILL"]);
  const restarted = new Store(path, { freeDiskFraction: () => 1, clock: Date.now });
  t.after(() => restarted.close());
  await restarted.recoverActions();
  restarted.flows.recover();
  for (let tick = 0; tick < 2; tick++) {
    await restarted.flows.pump();
    const [run, extra] = restarted.flows.runs(org, flow.id);
    assert.ok(run);
    assert.equal(extra, undefined);
    assert.deepEqual(restarted.flows.show(org, run.id).input, { count: 1 });
  }
});

test("a late schedule catch-up leaves a full minute before the next run", async (t) => {
  let now = Date.UTC(2026, 0, 1);
  const { store, org, workspace } = fixture(t, () => now);
  const flow = store.flows.create(
    org,
    workspace.id,
    "Minutos",
    triggered({ kind: "trigger.schedule", cron: "* * * * *" }),
  );
  await store.flows.enable(org, flow.id);
  now += 2 * 60_000 + 30_000;
  await store.flows.pump();
  assert.equal(store.flows.runs(org, flow.id).length, 1);
  now += 59_999;
  await store.flows.pump();
  assert.equal(store.flows.runs(org, flow.id).length, 1);
  now += 1;
  await store.flows.pump();
  const [newer, older] = store.flows.runs(org, flow.id);
  assert.ok(newer && older);
  assert.equal(Date.parse(newer.createdAt) - Date.parse(older.createdAt), 60_000);
});

test("a schedule deferred only by the one-minute floor fires with its original time and loses no turn", async (t) => {
  const start = Date.UTC(2026, 0, 1);
  let now = start;
  const { store, org, workspace, db } = fixture(t, () => now);
  const flow = store.flows.create(
    org,
    workspace.id,
    "Minutos",
    triggered({ kind: "trigger.schedule", cron: "* * * * *" }),
  );
  await store.flows.enable(org, flow.id);
  const scheduled = () =>
    db
      .prepare("SELECT scheduled_at FROM flow_run WHERE flow_id = ? ORDER BY scheduled_at")
      .all(flow.id)
      .map((row) => (row.scheduled_at as number) - start);
  // The 00:01 turn runs 59 seconds late, so the floor holds the 00:02 turn until 00:02:59.002.
  now = start + 60_000 + 59_002;
  await store.flows.pump();
  assert.deepEqual(scheduled(), [60_000]);
  now = start + 2 * 60_000 + 1;
  await store.flows.pump();
  now = start + 2 * 60_000 + 59_001;
  await store.flows.pump();
  assert.deepEqual(scheduled(), [60_000]);
  // The next scan after the floor opens crosses the 00:03 boundary. The held 00:02 turn must still run.
  now = start + 3 * 60_000 + 2;
  await store.flows.pump();
  assert.deepEqual(scheduled(), [60_000, 2 * 60_000]);
  assert.equal(store.listAudit(org, { kind: "flow.schedule.skipped" }).length, 0);
  // The same scan again starts nothing, and the unique key refuses a second run of that time.
  await store.flows.pump();
  assert.deepEqual(scheduled(), [60_000, 2 * 60_000]);
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO flow_run (org_id, id, flow_id, version, workspace_id, state, input, created_at, updated_at, scheduled_at)
           SELECT org_id, 'duplicate', flow_id, version, workspace_id, 'active', 'null', 0, 0, scheduled_at
           FROM flow_run WHERE flow_id = ? AND scheduled_at = ?`,
        )
        .run(flow.id, start + 2 * 60_000),
    /UNIQUE/,
  );
  // The 00:03 turn is held in turn and runs once the floor opens again.
  now = start + 4 * 60_000 + 2;
  await store.flows.pump();
  assert.deepEqual(scheduled(), [60_000, 2 * 60_000, 3 * 60_000]);
  assert.equal(store.listAudit(org, { kind: "flow.schedule.skipped" }).length, 0);
});

test("a held schedule turn survives a replay whose cursor write rolls back", async (t) => {
  const start = Date.UTC(2026, 0, 1);
  let now = start;
  const { store, org, workspace, db } = fixture(t, () => now);
  const flow = store.flows.create(
    org,
    workspace.id,
    "Minutos",
    triggered({ kind: "trigger.schedule", cron: "* * * * *" }),
  );
  await store.flows.enable(org, flow.id);
  const scheduled = () =>
    db
      .prepare("SELECT scheduled_at FROM flow_run WHERE flow_id = ? ORDER BY scheduled_at")
      .all(flow.id)
      .map((row) => (row.scheduled_at as number) - start);
  // The 00:01 turn runs late, so the floor holds the 00:02 turn.
  now = start + 60_000 + 59_002;
  await store.flows.pump();
  now = start + 2 * 60_000 + 59_001;
  await store.flows.pump();
  assert.deepEqual(scheduled(), [60_000]);
  // The replay of the held turn fails at its cursor write, after 00:03 is also due. The transaction rolls back.
  let refuse = true;
  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    if (refuse && sql.startsWith("UPDATE flow_trigger SET cursor")) {
      refuse = false;
      throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
    }
    return prepare.call(this, sql);
  });
  t.mock.method(console, "error", () => {});
  now = start + 3 * 60_000 + 2;
  await store.flows.pump().catch(() => {});
  assert.equal(refuse, false, "the cursor write was refused once");
  assert.deepEqual(scheduled(), [60_000], "the rolled-back replay started no run");
  // The retry still fires the held 00:02 turn with its own time, and skips nothing.
  await store.flows.pump();
  assert.deepEqual(scheduled(), [60_000, 2 * 60_000]);
  assert.equal(store.listAudit(org, { kind: "flow.schedule.skipped" }).length, 0);
});

test("an enable that rolls back keeps the turn the floor held", async (t) => {
  const start = Date.UTC(2026, 0, 1);
  let now = start;
  const { store, org, workspace, db } = fixture(t, () => now);
  const spec = triggered({ kind: "trigger.schedule", cron: "* * * * *" });
  const flow = store.flows.create(org, workspace.id, "Minutos", spec);
  await store.flows.enable(org, flow.id);
  const scheduled = () =>
    db
      .prepare("SELECT scheduled_at FROM flow_run WHERE flow_id = ? ORDER BY scheduled_at")
      .all(flow.id)
      .map((row) => (row.scheduled_at as number) - start);
  // The 00:01 turn runs late, so the floor holds the 00:02 turn.
  now = start + 60_000 + 59_002;
  await store.flows.pump();
  now = start + 2 * 60_000 + 59_001;
  await store.flows.pump();
  assert.deepEqual(scheduled(), [60_000]);
  // Enabling a second version fails at its trigger cursor and rolls back. Version 1 stays enabled.
  store.flows.update(org, flow.id, spec);
  let refuse = true;
  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    if (refuse && sql.startsWith("INSERT INTO flow_trigger")) {
      refuse = false;
      throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
    }
    return prepare.call(this, sql);
  });
  await assert.rejects(store.flows.enable(org, flow.id));
  assert.equal(refuse, false, "the enable met the refused write");
  // The held 00:02 turn of version 1 still fires with its own time.
  now = start + 3 * 60_000 + 2;
  await store.flows.pump();
  assert.deepEqual(scheduled(), [60_000, 2 * 60_000]);
  assert.equal(store.listAudit(org, { kind: "flow.schedule.skipped" }).length, 0);
});

const gated = (source: string, target: string) => ({
  version: 1,
  nodes: [
    { id: "start", kind: "trigger.manual" },
    { id: "count", kind: "app.invoke", appId: source, method: "count", arguments: [] },
    {
      id: "gate",
      kind: "branch",
      cases: [{ read: { source: "node", node: "count", pointer: "/n" }, compare: "greater_than", value: 2, to: "big" }],
      default: "small",
    },
    { id: "big", kind: "app.invoke", appId: target, method: "big", arguments: [] },
    { id: "bigTail", kind: "app.invoke", appId: target, method: "bigTail", arguments: [] },
    { id: "small", kind: "app.invoke", appId: target, method: "small", arguments: [] },
    { id: "smallTail", kind: "app.invoke", appId: target, method: "smallTail", arguments: [] },
  ],
  edges: [
    { from: "start", to: "count" },
    { from: "count", to: "gate" },
    { from: "gate", to: "big" },
    { from: "big", to: "bigTail" },
    { from: "gate", to: "small" },
    { from: "small", to: "smallTail" },
  ],
});

/** A manual trigger, one waiting node, and an App call that must not run until the wait ends. */
const waits = (node: Record<string, unknown>, appId: string) => ({
  version: 1,
  nodes: [
    { id: "start", kind: "trigger.manual" },
    { id: "wait", ...node },
    { id: "after", kind: "app.invoke", appId, method: "after", arguments: [] },
  ],
  edges: [
    { from: "start", to: "wait" },
    { from: "wait", to: "after" },
  ],
});
const delayed = (appId: string, minutes = 1) => waits({ kind: "delay", minutes }, appId);
const asking = (appId: string) => waits({ kind: "approval" }, appId);
const stepOf = (run: FlowRunView, nodeId: string) => run.steps.find((s) => s.nodeId === nodeId);
/** The recorded states of one step, from the audit log. */
const recorded = (events: { detail?: unknown }[], nodeId: string) =>
  events
    .map((event) => event.detail as { nodeId?: string; state?: string })
    .filter((detail) => detail.nodeId === nodeId)
    .map((detail) => detail.state);

test("a branch runs the edge it picked, skips the steps only the other edge reaches, and the run records them", async (t) => {
  const { store, org, workspace, app, calls } = fixture(t);
  const source = app("Lista");
  const target = app("Destino");
  let n = 3;
  store.flows.bind(async (_scope, appId, method, args, _actor, onInvocation) => {
    onInvocation("id");
    calls.push({ appId, method, args });
    return done(method === "count" ? { n } : { method }, "id");
  });
  const flow = store.flows.create(org, workspace.id, "Bifurca", gated(source.id, target.id));
  await store.flows.enable(org, flow.id);
  const big = await store.flows.run(org, flow.id, null);
  assert.equal(big.state, "done");
  assert.deepEqual(
    big.steps.map((step) => [step.nodeId, step.state]),
    [
      ["start", "done"],
      ["count", "done"],
      ["gate", "done"],
      ["big", "done"],
      ["bigTail", "done"],
      ["small", "skipped"],
      ["smallTail", "skipped"],
    ],
  );
  assert.deepEqual(stepOf(big, "gate")?.output, { edge: "big" });
  assert.deepEqual(
    calls.map((call) => call.method),
    ["count", "big", "bigTail"],
  );
  n = 1;
  calls.length = 0;
  const small = await store.flows.run(org, flow.id, null);
  assert.equal(small.state, "done");
  assert.deepEqual(
    small.steps.map((step) => step.state),
    ["done", "done", "done", "skipped", "skipped", "done", "done"],
  );
  assert.deepEqual(stepOf(small, "gate")?.output, { edge: "small" });
  assert.deepEqual(
    calls.map((call) => call.method),
    ["count", "small", "smallTail"],
  );
  const skipped = store
    .listAudit(org, { kind: "flow.step" })
    .filter((event) => (event.detail as { state?: string }).state === "skipped");
  assert.equal(skipped.length, 4, "each skipped step is in the audit log");
});

test("a branch with no case that holds and no default follows no edge, and the run still finishes", async (t) => {
  const { store, org, workspace, app, calls } = fixture(t);
  const source = app("Lista");
  const target = app("Destino");
  store.flows.bind(async (_scope, appId, method, args, _actor, onInvocation) => {
    onInvocation("id");
    calls.push({ appId, method, args });
    return done({ n: 0 }, "id");
  });
  const spec = gated(source.id, target.id);
  const { default: _unused, ...gate } = spec.nodes[2] as Record<string, unknown>;
  spec.nodes[2] = gate as never;
  const flow = store.flows.create(org, workspace.id, "Sin camino", spec);
  await store.flows.enable(org, flow.id);
  const run = await store.flows.run(org, flow.id, null);
  assert.equal(run.state, "done");
  assert.deepEqual(stepOf(run, "gate")?.output, { edge: null });
  assert.deepEqual(
    run.steps.filter((step) => step.state === "skipped").map((step) => step.nodeId),
    ["big", "bigTail", "small", "smallTail"],
  );
  assert.deepEqual(
    calls.map((call) => call.method),
    ["count"],
  );
});

test("a branch reads the run input, and a case that reads a missing value does not hold", async (t) => {
  const { store, org, workspace, app, calls } = fixture(t);
  const target = app("Destino");
  const spec = {
    version: 1,
    nodes: [
      { id: "start", kind: "trigger.manual" },
      {
        id: "gate",
        kind: "branch",
        cases: [{ read: { source: "input", pointer: "/flag" }, compare: "equals", value: true, to: "yes" }],
        default: "no",
      },
      { id: "yes", kind: "app.invoke", appId: target.id, method: "yes", arguments: [] },
      { id: "no", kind: "app.invoke", appId: target.id, method: "no", arguments: [] },
    ],
    edges: [
      { from: "start", to: "gate" },
      { from: "gate", to: "yes" },
      { from: "gate", to: "no" },
    ],
  };
  const flow = store.flows.create(org, workspace.id, "Entrada", spec);
  await store.flows.enable(org, flow.id);
  await store.flows.run(org, flow.id, { flag: true });
  await store.flows.run(org, flow.id, { flag: "true" });
  await store.flows.run(org, flow.id, {});
  assert.deepEqual(
    calls.map((call) => call.method),
    ["yes", "no", "no"],
  );
});

test("a delay waits, survives a restart, and wakes once when its minute passes", async (t) => {
  let now = Date.UTC(2026, 0, 1);
  const { store, org, workspace, app, path, db, stop } = fixture(t, () => now);
  const target = app("Destino");
  const flow = store.flows.create(org, workspace.id, "Espera", delayed(target.id));
  await store.flows.enable(org, flow.id);
  const run = await store.flows.run(org, flow.id, null);
  assert.equal(run.state, "waiting");
  assert.equal(stepOf(run, "wait")?.state, "waiting");
  assert.equal(stepOf(run, "wait")?.until, new Date(now + 60_000).toISOString());
  assert.equal(stepOf(run, "after")?.state, "ready");
  now += 59_999;
  await store.flows.pump();
  assert.equal(store.flows.show(org, run.id).state, "waiting");

  await stop();
  const calls: string[] = [];
  const restarted = new Store(path, { freeDiskFraction: () => 1, clock: () => now });
  t.after(() => restarted.close());
  restarted.flows.bind(async (_scope, _appId, method, _args, _actor, onInvocation) => {
    onInvocation("id");
    calls.push(method);
    return done(method, "id");
  });
  restarted.flows.recover();
  await restarted.flows.pump();
  assert.equal(restarted.flows.show(org, run.id).state, "waiting", "one millisecond early after the restart");
  assert.equal(calls.length, 0);
  now += 1;
  await Promise.all([restarted.flows.pump(), restarted.flows.pump()]);
  const finished = restarted.flows.show(org, run.id);
  assert.equal(finished.state, "done");
  assert.deepEqual(calls, ["after"]);
  assert.equal(stepOf(finished, "wait")?.state, "done");
  assert.deepEqual(recorded(restarted.listAudit(org, { kind: "flow.step" }), "wait"), ["waiting", "done"]);
  await restarted.flows.pump();
  assert.deepEqual(calls, ["after"]);
  assert.equal(Number(db.prepare("SELECT count(*) AS n FROM flow_step WHERE state = 'waiting'").get()?.n), 0);
});

test("a delay that another scan already woke is not woken twice", async (t) => {
  let now = Date.UTC(2026, 0, 1);
  const { store, org, workspace, app, calls, db } = fixture(t, () => now);
  const target = app("Destino");
  const flow = store.flows.create(org, workspace.id, "Espera", delayed(target.id));
  await store.flows.enable(org, flow.id);
  const run = await store.flows.run(org, flow.id, null);
  now += 60_000;
  // Another connection finishes the wait between this scan's read of the due step and its write.
  const prepare = DatabaseSync.prototype.prepare;
  let raced = 0;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    const statement = prepare.call(this, sql);
    if (!sql.startsWith("SELECT") || !sql.includes("wake_at <= ?")) return statement;
    const all = statement.all.bind(statement) as StatementSync["all"];
    statement.all = ((...args: never[]) => {
      const rows = all(...args);
      raced += rows.length;
      db.prepare("UPDATE flow_step SET state = 'done' WHERE state = 'waiting'").run();
      return rows;
    }) as StatementSync["all"];
    return statement;
  });
  await store.flows.pump();
  assert.ok(raced > 0, "the scan found the due step before the other connection finished it");
  assert.equal(store.flows.show(org, run.id).state, "done");
  assert.deepEqual(
    calls.map((call) => call.method),
    ["after"],
  );
  assert.deepEqual(
    recorded(store.listAudit(org, { kind: "flow.step" }), "wait"),
    ["waiting"],
    "the lost scan wrote nothing for the step",
  );
});

test("an approval waits for the owner, who approves it, and the next step runs once", async (t) => {
  const { store, org, workspace, app, calls } = fixture(t);
  const target = app("Destino");
  const flow = store.flows.create(org, workspace.id, "Pide", asking(target.id));
  await store.flows.enable(org, flow.id);
  const run = await store.flows.run(org, flow.id, null);
  assert.equal(run.state, "waiting");
  assert.equal(stepOf(run, "wait")?.state, "waiting");
  assert.equal(stepOf(run, "wait")?.decision, null);
  assert.equal(calls.length, 0);
  assert.equal(store.listActions(org, workspace.id).length, 0, "an approval is not a row of the action table");
  const approved = await store.flows.approve(org, run.id, stepOf(run, "wait")?.id);
  assert.equal(approved.state, "done");
  assert.equal(stepOf(approved, "wait")?.state, "done");
  assert.equal(stepOf(approved, "wait")?.decision, "approved");
  assert.deepEqual(
    calls.map((call) => call.method),
    ["after"],
  );
  const event = store.listAudit(org, { kind: "flow.approve" });
  assert.equal(event.length, 1);
  assert.equal(event[0]?.actorId, "local-owner");
  assert.equal(event[0]?.subjectId, stepOf(approved, "wait")?.id);
});

test("a denied approval fails the step and the run and leaves the rest unrun", async (t) => {
  const { store, org, workspace, app, calls } = fixture(t);
  const target = app("Destino");
  const flow = store.flows.create(org, workspace.id, "Rechaza", asking(target.id));
  await store.flows.enable(org, flow.id);
  const run = await store.flows.run(org, flow.id, null);
  const denied = await store.flows.deny(org, run.id, stepOf(run, "wait")?.id);
  assert.equal(denied.state, "failed");
  assert.equal(stepOf(denied, "wait")?.state, "failed");
  assert.equal(stepOf(denied, "wait")?.decision, "denied");
  assert.equal(stepOf(denied, "after")?.state, "ready");
  assert.equal(calls.length, 0);
  assert.equal(store.listAudit(org, { kind: "flow.deny" }).length, 1);
  await store.flows.pump();
  assert.equal(calls.length, 0);
});

test("only the owner decides an approval, and the owner's same decision succeeds after each refusal", async (t) => {
  const { store, org, workspace, app, calls, member } = fixture(t);
  const target = app("Destino");
  const asked = store.flows.create(org, workspace.id, "Pide", asking(target.id));
  const waited = store.flows.create(org, workspace.id, "Espera", delayed(target.id));
  await store.flows.enable(org, asked.id);
  await store.flows.enable(org, waited.id);

  const first = await store.flows.run(org, asked.id, null);
  const firstStep = stepOf(first, "wait")?.id;
  await assert.rejects(store.flows.approve(member, first.id, firstStep), /no está disponible/);
  assert.equal(store.flows.show(org, first.id).state, "waiting", "the refusal changed nothing");
  assert.equal((await store.flows.approve(org, first.id, firstStep)).state, "done");

  const second = await store.flows.run(org, asked.id, null);
  const secondStep = stepOf(second, "wait")?.id;
  await assert.rejects(store.flows.deny(member, second.id, secondStep), /no está disponible/);
  assert.equal(store.flows.show(org, second.id).state, "waiting");
  assert.equal((await store.flows.deny(org, second.id, secondStep)).state, "failed");

  const again = await store.flows.run(org, asked.id, null);
  const againStep = stepOf(again, "wait")?.id;
  assert.equal((await store.flows.approve(org, again.id, againStep)).state, "done");
  await assert.rejects(store.flows.approve(org, again.id, againStep), /no espera una aprobación/);
  await assert.rejects(store.flows.deny(org, again.id, againStep), /no espera una aprobación/);
  assert.equal(
    stepOf(store.flows.show(org, again.id), "wait")?.decision,
    "approved",
    "a late decision changes nothing",
  );

  const delay = await store.flows.run(org, waited.id, null);
  await assert.rejects(store.flows.approve(org, delay.id, stepOf(delay, "wait")?.id), /no espera una aprobación/);
  assert.equal(store.flows.show(org, delay.id).state, "waiting");
  const control = await store.flows.run(org, asked.id, null);
  assert.equal(
    (await store.flows.approve(org, control.id, stepOf(control, "wait")?.id)).state,
    "done",
    "the control: the same call on an approval",
  );

  await assert.rejects(store.flows.approve(org, "no-such-run", "no-such-step"), /no está disponible/);
  assert.deepEqual(
    calls.map((call) => call.method),
    ["after", "after", "after"],
  );
  assert.equal(
    store.listAudit(org, { kind: "flow.approve" }).length + store.listAudit(org, { kind: "flow.deny" }).length,
    4,
    "a refused decision is not audited as a decision",
  );
});

test("two decisions at once apply one, and the next step runs once", async (t) => {
  const { store, org, workspace, app, calls } = fixture(t);
  const target = app("Destino");
  const flow = store.flows.create(org, workspace.id, "Doble", asking(target.id));
  await store.flows.enable(org, flow.id);
  const run = await store.flows.run(org, flow.id, null);
  const step = stepOf(run, "wait")?.id;
  const results = await Promise.allSettled([
    store.flows.approve(org, run.id, step),
    store.flows.approve(org, run.id, step),
    store.flows.deny(org, run.id, step),
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(store.flows.show(org, run.id).state, "done");
  assert.deepEqual(
    calls.map((call) => call.method),
    ["after"],
  );
});

test("a waiting run is not in flight, and the waiting bound is 100 runs", async (t) => {
  const { store, org, workspace, app, calls } = fixture(t);
  const target = app("Destino");
  const busy = app("Ocupada");
  store.flows.bind(async (_scope, appId, method, args, _actor, onInvocation) => {
    onInvocation("id");
    calls.push({ appId, method, args });
    return appId === busy.id ? { status: "busy" } : done(method, "id");
  });
  const asked = store.flows.create(org, workspace.id, "Pide", asking(target.id));
  await store.flows.enable(org, asked.id);
  const runs = [];
  for (let i = 0; i < MAX_IN_FLIGHT + 2; i += 1) runs.push(await store.flows.run(org, asked.id, null));
  assert.equal(runs.length, 12, "twelve waiting runs are more than the ten in flight");
  const stuck = store.flows.create(org, workspace.id, "Atascada", {
    version: 1,
    nodes: [
      { id: "start", kind: "trigger.manual" },
      { id: "stuck", kind: "app.invoke", appId: busy.id, method: "stuck", arguments: [] },
    ],
    edges: [{ from: "start", to: "stuck" }],
  });
  await store.flows.enable(org, stuck.id);
  for (let i = 0; i < MAX_IN_FLIGHT; i += 1) {
    assert.equal((await store.flows.run(org, stuck.id, null)).state, "active");
  }
  await assert.rejects(store.flows.run(org, stuck.id, null), /flow_busy/, "the eleventh in flight");
  store.flows.disable(org, stuck.id);
  // 12 waiting runs and 10 paused ones are 22 of the 100.
  for (let i = 22; i < 100; i += 1) runs.push(await store.flows.run(org, asked.id, null));
  await assert.rejects(store.flows.run(org, asked.id, null), /flow_busy/, "the 101st waiting run");
  const first = runs[0];
  assert.ok(first);
  assert.equal((await store.flows.approve(org, first.id, stepOf(first, "wait")?.id)).state, "done");
  assert.equal((await store.flows.run(org, asked.id, null)).state, "waiting", "a decided run frees a place");
});

test("a woken run waits its turn paused when the workspace is full, and resumes when a slot frees", async (t) => {
  let now = Date.UTC(2026, 0, 1);
  const { store, org, workspace, app, calls } = fixture(t, () => now);
  const target = app("Destino");
  const busy = app("Ocupada");
  store.flows.bind(async (_scope, appId, method, args, _actor, onInvocation) => {
    onInvocation("id");
    calls.push({ appId, method, args });
    return appId === busy.id ? { status: "busy" } : done(method, "id");
  });
  const sleeper = store.flows.create(org, workspace.id, "Duerme", delayed(target.id));
  await store.flows.enable(org, sleeper.id);
  const sleeping = await store.flows.run(org, sleeper.id, null);
  const stuck = store.flows.create(org, workspace.id, "Atascada", {
    version: 1,
    nodes: [
      { id: "start", kind: "trigger.manual" },
      { id: "stuck", kind: "app.invoke", appId: busy.id, method: "stuck", arguments: [] },
    ],
    edges: [{ from: "start", to: "stuck" }],
  });
  await store.flows.enable(org, stuck.id);
  for (let i = 0; i < MAX_IN_FLIGHT; i += 1) await store.flows.run(org, stuck.id, null);
  now += 60_000;
  await store.flows.pump();
  assert.equal(store.flows.show(org, sleeping.id).state, "paused", "the wake found the ten slots taken");
  assert.equal(stepOf(store.flows.show(org, sleeping.id), "wait")?.state, "done");
  assert.equal(
    calls.some((call) => call.method === "after"),
    false,
  );
  store.flows.disable(org, stuck.id);
  await store.flows.pump();
  assert.equal(store.flows.show(org, sleeping.id).state, "done");
  assert.equal(calls.filter((call) => call.method === "after").length, 1);
});

test("disabling a flow admits no step after an approval or a delay, and enabling it continues", async (t) => {
  let now = Date.UTC(2026, 0, 1);
  const { store, org, workspace, app, calls } = fixture(t, () => now);
  const target = app("Destino");
  const asked = store.flows.create(org, workspace.id, "Pide", asking(target.id));
  const slept = store.flows.create(org, workspace.id, "Duerme", delayed(target.id));
  await store.flows.enable(org, asked.id);
  await store.flows.enable(org, slept.id);
  const approval = await store.flows.run(org, asked.id, null);
  const delay = await store.flows.run(org, slept.id, null);
  store.flows.disable(org, asked.id);
  store.flows.disable(org, slept.id);
  assert.equal(store.flows.show(org, approval.id).state, "paused");
  assert.equal(stepOf(store.flows.show(org, approval.id), "wait")?.state, "waiting");
  const decided = await store.flows.approve(org, approval.id, stepOf(approval, "wait")?.id);
  assert.equal(decided.state, "paused", "a decision does not admit the next step of a disabled flow");
  assert.equal(stepOf(decided, "wait")?.state, "done");
  assert.equal(stepOf(decided, "after")?.state, "ready");
  now += 120_000;
  await store.flows.pump();
  assert.equal(
    stepOf(store.flows.show(org, delay.id), "wait")?.state,
    "waiting",
    "a disabled flow's delay does not wake",
  );
  assert.equal(calls.length, 0);
  await store.flows.enable(org, asked.id);
  await store.flows.enable(org, slept.id);
  await store.flows.pump();
  assert.equal(store.flows.show(org, approval.id).state, "done");
  assert.equal(store.flows.show(org, delay.id).state, "done");
  assert.equal(calls.length, 2);
});

test("a paused run that waits can be dropped, and a run that is only waiting cannot", async (t) => {
  const { store, org, workspace, app } = fixture(t);
  const target = app("Destino");
  const flow = store.flows.create(org, workspace.id, "Espera", delayed(target.id, 5));
  await store.flows.enable(org, flow.id);
  const run = await store.flows.run(org, flow.id, null);
  assert.throws(() => store.flows.drop(org, run.id), /no está en pausa/);
  store.flows.disable(org, flow.id);
  const dropped = store.flows.drop(org, run.id);
  assert.equal(dropped.state, "failed");
  assert.equal(stepOf(dropped, "wait")?.state, "failed");
});

test("a delay wake that cannot read retries on the backoff without rejecting, and stops on close", async (t) => {
  const f = fixture(t, Date.now, { timers: true });
  const { store, db, org, workspace, app, calls, stop } = f;
  const target = app("Destino");
  const flow = store.flows.create(org, workspace.id, "Espera", delayed(target.id));
  await store.flows.enable(org, flow.id);
  const run = await store.flows.run(org, flow.id, null);
  db.prepare("UPDATE flow_step SET wake_at = 1 WHERE state = 'waiting'").run();
  const prepare = DatabaseSync.prototype.prepare;
  let reads = 0;
  let refuse = true;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    if (sql.startsWith("SELECT") && sql.includes("wake_at <= ?")) {
      reads++;
      if (refuse) throw new Error("wake read refused");
    }
    return prepare.call(this, sql);
  });
  const unhandled: unknown[] = [];
  const capture = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", capture);
  t.after(() => process.off("unhandledRejection", capture));
  const logs = t.mock.method(console, "error", () => {});
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  store.flows.pumpInBackground();
  await flush();
  assert.equal(reads, 1);
  assert.equal(logs.mock.calls.length, 1);
  assert.equal(store.flows.show(org, run.id).state, "waiting");
  t.mock.timers.tick(SAVE_BACKOFF_MS[0]);
  await flush();
  assert.equal(reads, 2);
  refuse = false;
  t.mock.timers.tick(SAVE_BACKOFF_MS[1]);
  for (let turn = 0; turn < 20 && store.flows.show(org, run.id).state !== "done"; turn++) await flush();
  assert.equal(store.flows.show(org, run.id).state, "done");
  assert.deepEqual(
    calls.map((call) => call.method),
    ["after"],
  );
  const settled = reads;
  await stop();
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(reads, settled, "nothing reads after close");
  await assert.rejects(store.flows.pump(), /deteniendo/);
  assert.deepEqual(unhandled, []);
});

test("an approval survives a restart, and the decision after it runs the next step once", async (t) => {
  const { store, org, workspace, app, path, stop } = fixture(t);
  const target = app("Destino");
  const flow = store.flows.create(org, workspace.id, "Pide", asking(target.id));
  await store.flows.enable(org, flow.id);
  const run = await store.flows.run(org, flow.id, null);
  const step = stepOf(run, "wait")?.id;
  assert.equal(run.state, "waiting");
  await stop();
  const calls: string[] = [];
  const restarted = new Store(path, { freeDiskFraction: () => 1 });
  t.after(() => restarted.close());
  restarted.flows.bind(async (_scope, _appId, method, _args, _actor, onInvocation) => {
    onInvocation("id");
    calls.push(method);
    return done(method, "id");
  });
  restarted.flows.recover();
  await restarted.flows.pump();
  assert.equal(restarted.flows.show(org, run.id).state, "waiting", "a restart decides nothing");
  assert.deepEqual(calls, []);
  const results = await Promise.allSettled([
    restarted.flows.approve(org, run.id, step),
    restarted.flows.approve(org, run.id, step),
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(restarted.flows.show(org, run.id).state, "done");
  assert.deepEqual(calls, ["after"]);
  await restarted.flows.pump();
  assert.deepEqual(calls, ["after"]);
});

test("a trigger scan that keeps failing does not starve a due delay", async (t) => {
  const f = fixture(t, Date.now, { timers: true });
  const { store, db, org, workspace, app, calls } = f;
  const target = app("Destino");
  const flow = store.flows.create(org, workspace.id, "Espera", delayed(target.id));
  await store.flows.enable(org, flow.id);
  const run = await store.flows.run(org, flow.id, null);
  db.prepare("UPDATE flow_step SET wake_at = 1 WHERE state = 'waiting'").run();
  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    if (sql.includes("FROM flow_trigger t")) throw new Error("trigger read refused");
    return prepare.call(this, sql);
  });
  t.mock.method(console, "error", () => {});
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  store.flows.pumpInBackground();
  for (let turn = 0; turn < 20 && store.flows.show(org, run.id).state !== "done"; turn++) await flush();
  assert.equal(store.flows.show(org, run.id).state, "done");
  assert.deepEqual(
    calls.map((call) => call.method),
    ["after"],
  );
});

/** Two approvals in a row, then the App that must not run until the second is decided. */
const askingTwice = (appId: string) => ({
  version: 1,
  nodes: [
    { id: "start", kind: "trigger.manual" },
    { id: "first", kind: "approval" },
    { id: "second", kind: "approval" },
    { id: "after", kind: "app.invoke", appId, method: "after", arguments: [] },
  ],
  edges: [
    { from: "start", to: "first" },
    { from: "first", to: "second" },
    { from: "second", to: "after" },
  ],
});

test("a repeated approval of the first step is refused, and approving the next step by its id runs the app", async (t) => {
  const { store, org, workspace, app, calls } = fixture(t);
  const target = app("Destino");
  const flow = store.flows.create(org, workspace.id, "Dos", askingTwice(target.id));
  await store.flows.enable(org, flow.id);
  const run = await store.flows.run(org, flow.id, null);
  const first = stepOf(run, "first");
  assert.ok(first);
  assert.equal(run.state, "waiting");
  assert.equal(first.state, "waiting");
  assert.equal(store.flows.show(org, run.id).steps.find((step) => step.id === first.id)?.nodeId, "first");
  const moved = await store.flows.approve(org, run.id, first.id);
  assert.equal(stepOf(moved, "first")?.decision, "approved");
  const second = stepOf(store.flows.show(org, run.id), "second");
  assert.ok(second?.id, "the waiting approval's id is on the run agos flow show returns");
  assert.equal(second.state, "waiting");
  await assert.rejects(
    store.flows.approve(org, run.id, first.id),
    /no espera una aprobación/,
    "a repeated decision for the first step is refused",
  );
  await assert.rejects(store.flows.deny(org, run.id, first.id), /no espera una aprobación/);
  const still = store.flows.show(org, run.id);
  assert.equal(stepOf(still, "second")?.state, "waiting");
  assert.equal(stepOf(still, "first")?.decision, "approved", "the refusal changes nothing");
  assert.equal(calls.length, 0, "the app behind the second approval was not invoked");
  assert.equal(store.listAudit(org, { kind: "flow.approve" }).length, 1);
  const finished = await store.flows.approve(org, run.id, second.id);
  assert.equal(finished.state, "done", "the control: the waiting step, named by its own id, is approved");
  assert.deepEqual(
    calls.map((call) => call.method),
    ["after"],
  );
});

test("with 99 waiting runs the second admission is flow_busy while the first can wait, and with 98 both can wait", async (t) => {
  const { store, db, org, workspace, app } = fixture(t);
  const target = app("Destino");
  const slow = app("Lenta");
  const blockers: Array<() => void> = [];
  const release = () => {
    const pending = blockers.splice(0);
    for (const resolve of pending) resolve();
  };
  t.after(release);
  let held = 0;
  store.flows.bind(async (_scope, _appId, method, _args, _actor, onInvocation) => {
    onInvocation("id");
    if (method === "hold") {
      held += 1;
      await new Promise<void>((resolve) => {
        blockers.push(resolve);
      });
    }
    return done(method, "id");
  });
  const asked = store.flows.create(org, workspace.id, "Pide", asking(target.id));
  const holding = store.flows.create(org, workspace.id, "Sostiene", {
    version: 1,
    nodes: [
      { id: "start", kind: "trigger.manual" },
      { id: "hold", kind: "app.invoke", appId: slow.id, method: "hold", arguments: [] },
      { id: "ask", kind: "approval" },
    ],
    edges: [
      { from: "start", to: "hold" },
      { from: "hold", to: "ask" },
    ],
  });
  await store.flows.enable(org, asked.id);
  await store.flows.enable(org, holding.id);
  const fillers = [];
  for (let i = 0; i < 99; i += 1) fillers.push(await store.flows.run(org, asked.id, null));
  const parked = () =>
    Number(
      (
        db
          .prepare(
            `SELECT count(*) AS count FROM flow_run r
             WHERE r.workspace_id = ? AND EXISTS (
               SELECT 1 FROM flow_step w WHERE w.org_id = r.org_id AND w.run_id = r.id AND w.state = 'waiting')`,
          )
          .get(workspace.id) as { count: number }
      ).count,
    );
  assert.equal(parked(), 99);
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const first = store.flows.run(org, holding.id, null);
  first.catch(() => {});
  for (let turn = 0; turn < 20 && held < 1; turn++) await flush();
  assert.equal(held, 1, "the first run is admitted while its app call is outstanding");
  const second = store.flows.run(org, holding.id, null);
  second.catch(() => {});
  for (let turn = 0; turn < 20 && held < 2; turn++) await flush();
  assert.equal(held, 1, "the second run is not admitted");
  await assert.rejects(second, /flow_busy/, "the second admission at 99 waiting");
  release();
  assert.equal((await first).state, "waiting", "the admitted run can wait");
  assert.equal(parked(), 100);

  const spare = fillers[0];
  const other = fillers[1];
  assert.ok(spare && other);
  await store.flows.approve(org, spare.id, stepOf(spare, "wait")?.id);
  await store.flows.approve(org, other.id, stepOf(other, "wait")?.id);
  assert.equal(parked(), 98);
  const before = held;
  const left = store.flows.run(org, holding.id, null);
  const right = store.flows.run(org, holding.id, null);
  left.catch(() => {});
  right.catch(() => {});
  for (let turn = 0; turn < 40 && held < before + 2; turn++) await flush();
  assert.equal(held, before + 2, "control: both runs are admitted with 98 waiting");
  release();
  const settled = await Promise.all([left, right]);
  assert.deepEqual(
    settled.map((run) => run.state),
    ["waiting", "waiting"],
    "control: both admitted runs can wait",
  );
  assert.equal(parked(), 100);
});

test("a failing delay wake does not starve a later due delay, and the oldest wakes once the write succeeds", async (t) => {
  const { store, db, org, workspace, app, calls } = fixture(t, Date.now, { timers: true });
  const target = app("Destino");
  const flow = store.flows.create(org, workspace.id, "Espera", delayed(target.id));
  await store.flows.enable(org, flow.id);
  const older = await store.flows.run(org, flow.id, null);
  const middle = await store.flows.run(org, flow.id, null);
  const later = await store.flows.run(org, flow.id, null);
  const olderStep = stepOf(older, "wait");
  const middleStep = stepOf(middle, "wait");
  const laterStep = stepOf(later, "wait");
  assert.ok(olderStep && middleStep && laterStep);
  db.prepare("UPDATE flow_step SET wake_at = ? WHERE id = ?").run(1, olderStep.id);
  db.prepare("UPDATE flow_step SET wake_at = ? WHERE id = ?").run(2, middleStep.id);
  db.prepare("UPDATE flow_step SET wake_at = ? WHERE id = ?").run(3, laterStep.id);
  const prepare = DatabaseSync.prototype.prepare;
  let refuse = true;
  const failing = new Set([olderStep.id, middleStep.id]);
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    const statement = prepare.call(this, sql);
    if (!sql.startsWith("UPDATE") || !sql.includes("wake_at <= ?")) return statement;
    const run = statement.run;
    statement.run = (...args: unknown[]) => {
      const stepId = args[1];
      if (refuse && typeof stepId === "string" && failing.has(stepId)) throw new Error("wake write refused");
      return Reflect.apply(run, statement, args);
    };
    return statement;
  });
  const logs = t.mock.method(console, "error", () => {});
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await store.flows.pump().catch(() => {});
  assert.equal(store.flows.show(org, later.id).state, "done", "a later due delay still wakes");
  assert.equal(store.flows.show(org, older.id).state, "waiting", "the oldest wake is still failing");
  assert.equal(store.flows.show(org, middle.id).state, "waiting");
  assert.equal(logs.mock.calls.length, 1, "one scan reports the failure once, not once per step");
  assert.deepEqual(
    calls.map((call) => call.method),
    ["after"],
  );
  refuse = false;
  await store.flows.pump();
  assert.equal(store.flows.show(org, older.id).state, "done", "control: the oldest wakes once the write succeeds");
  assert.equal(store.flows.show(org, middle.id).state, "done");
  assert.deepEqual(
    calls.map((call) => call.method),
    ["after", "after", "after"],
  );
});
