import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { CallResult, JsonValue, OrgId, ProcessId, UserId } from "../../protocol/src/index.ts";
import { sha256 } from "../../protocol/src/index.ts";
import { type ChangeSet, ChangeSetBuilder, meets } from "./change-sets.ts";
import { migrate } from "./migrations.ts";
import { KV_LIST_PAGE_BYTES, KV_MAX_KEYS, KV_MAX_VALUE_BYTES } from "./resources.ts";
import { type AccessDecision, type InvocationActor, LOCAL_OWNER, Store, type StoreOptions } from "./store.ts";

function fixture(t: { after(fn: () => void): void }, options?: StoreOptions) {
  const dir = mkdtempSync(join(homedir(), ".agos-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "control.sqlite");
  const store = new Store(path, options);
  t.after(() => store.close());
  const org = store.createOrg();
  const workspace = store.createWorkspace(org, "Taller");
  const bundle = store.uploadBundle(org, "main.js", [{ path: "main.js", bytes: Uint8Array.of(1) }]);
  const app = (name = "Notas") => store.createApp(org, name, workspace.id, bundle.id, "container");
  return { path, store, org, workspace, bundle, app };
}

const error = (code: string) => ({ status: "error", code });
const pick = (result: CallResult) =>
  result.status === "error" ? { status: result.status, code: result.code } : result;

test("grants link an app and a resource of the same workspace, with one live binding name per app", (t) => {
  const { store, org, workspace, bundle, app } = fixture(t);
  const notes = app();
  const resource = store.createResource(org, workspace.id, "kv");
  const other = store.createWorkspace(org, "Otro");
  const foreign = store.createResource(org, other.id, "kv");
  assert.throws(() => store.createGrant(org, notes.id, foreign.id, "NOTES", ["get"]), {
    message: "El recurso pertenece a otro workspace.",
  });
  const otherOrg = store.createOrg();
  const otherOrgWorkspace = store.createWorkspace(otherOrg, "Ajeno");
  const otherOrgResource = store.createResource(otherOrg, otherOrgWorkspace.id, "kv");
  assert.throws(() => store.createGrant(org, notes.id, otherOrgResource.id, "NOTES", ["get"]), {
    message: "Recurso no disponible.",
  });
  store.uploadBundle(otherOrg, "main.js", [{ path: "main.js", bytes: Uint8Array.of(1) }]);
  const otherOrgApp = store.createApp(otherOrg, "Ajena", otherOrgWorkspace.id, bundle.id, "container");
  assert.throws(() => store.createGrant(org, otherOrgApp.id, resource.id, "NOTES", ["get"]), {
    message: "App no disponible.",
  });
  assert.throws(() => store.createResource(org, workspace.id, "inexistente"), {
    message: "Tipo de recurso no válido.",
  });
  assert.throws(() => store.createGrant(org, notes.id, resource.id, "no válido", ["get"]), {
    message: "Binding no válido.",
  });
  assert.throws(() => store.createGrant(org, notes.id, resource.id, "NOTES", ["exec"]), {
    message: "Métodos no válidos.",
  });
  assert.throws(() => store.createGrant(org, notes.id, resource.id, "NOTES", ["__proto__"]), {
    message: "Métodos no válidos.",
  });
  assert.throws(() => store.createGrant(org, notes.id, resource.id, "NOTES", []), { message: "Métodos no válidos." });
  const grant = store.createGrant(org, notes.id, resource.id, "NOTES", ["get"]);
  assert.throws(() => store.createGrant(org, notes.id, resource.id, "NOTES", ["put"]), {
    message: "La app ya tiene ese binding.",
  });
  store.revokeGrant(org, grant.id);
  assert.throws(() => store.revokeGrant(org, grant.id), { message: "Grant no disponible." });
  assert.equal(store.createGrant(org, notes.id, resource.id, "NOTES", ["put"]).binding, "NOTES");
  assert.deepEqual(
    store
      .listAudit(org)
      .map((event) => event.kind)
      .filter((kind) => kind.startsWith("grant.") || kind === "resource.create"),
    ["resource.create", "resource.create", "grant.create", "grant.revoke", "grant.create"],
  );
});

test("dispatch refuses every call it cannot trace to a live grant on a running process", async (t) => {
  const { store, org, workspace, app } = fixture(t);
  const notes = app();
  const resource = store.createResource(org, workspace.id, "kv");
  const grant = store.createGrant(org, notes.id, resource.id, "NOTES", ["get", "put"]);
  const { process } = store.startProcess(org, notes.id);
  const call = async (method: string, args: unknown, binding = "NOTES", id = process.id) =>
    pick(await store.dispatch(org, id, binding, method, args));
  assert.deepEqual(await call("put", ["a", { n: 1 }]), { status: "done", value: null });
  assert.deepEqual(await call("get", ["a"]), { status: "done", value: { n: 1 } });
  assert.deepEqual(await call("get", ["a"], "NOTES", "desconocido" as ProcessId), error("unknown_process"));
  assert.deepEqual(await call("get", ["a"], "DB"), error("no_grant"));
  assert.deepEqual(await call("exec", ["a"]), error("unknown_method"));
  assert.deepEqual(await call("toString", []), error("unknown_method"));
  assert.deepEqual(await call("delete", ["a"]), error("method_not_granted"));
  assert.deepEqual(await call("get", []), error("invalid_arguments"));
  assert.deepEqual(await call("get", [""]), error("invalid_arguments"));
  assert.deepEqual(await call("get", "a"), error("invalid_arguments"));
  assert.deepEqual(await call("put", ["a", undefined]), error("invalid_arguments"));
  assert.deepEqual(await call("put", ["a", () => 1]), error("invalid_arguments"));
  store.revokeGrant(org, grant.id);
  assert.deepEqual(await call("get", ["a"]), error("grant_revoked"));
  const other = store.startProcess(org, app("Otra").id).process;
  store.endProcess(org, other.id, "stopped");
  assert.deepEqual(await call("get", ["a"], "NOTES", other.id), error("process_stopped"));
  const calls = store.listAudit(org).filter((event) => event.kind === "capability.call");
  assert.equal(calls.length, 14);
  assert.deepEqual(calls[0]?.detail, {
    binding: "NOTES",
    method: "put",
    status: "done",
    actor: LOCAL_OWNER,
    writeSet: writeSet(calls[0]?.detail),
  });
  assert.equal(writeSet(calls[0]?.detail)?.entries[0]?.kind, "kv-key");
  assert.deepEqual(calls.at(-1)?.detail, {
    binding: "NOTES",
    method: "get",
    status: "error",
    code: "process_stopped",
    actor: LOCAL_OWNER,
  });
});

test("a manual grant holds valid writes but not reads", async (t) => {
  const { store, org, workspace, app } = fixture(t);
  const notes = app();
  const resource = store.createResource(org, workspace.id, "kv");
  const grant = store.createGrant(org, notes.id, resource.id, "NOTES", ["get", "put"], "manual");
  const { process } = store.startProcess(org, notes.id);
  assert.equal(grant.approval, "manual");
  assert.deepEqual(store.listActions(org), []);
  assert.deepEqual(pick(await store.dispatch(org, process.id, "NOTES", "put", [])), error("invalid_arguments"));
  const pending = await store.dispatch(org, process.id, "NOTES", "put", ["a", 1]);
  assert.equal(pending.status, "pending");
  assert.deepEqual(await store.dispatch(org, process.id, "NOTES", "get", ["a"]), { status: "done", value: null });
  assert.deepEqual(store.listActions(org), [
    { id: pending.actionId, grantId: grant.id, method: "put", args: ["a", 1], state: "proposed" },
  ]);
});

test("manual writes cannot bypass the disk reserve at proposal or approval", async (t) => {
  let freeDiskFraction = 1;
  const { store, org, workspace, app } = fixture(t, { freeDiskFraction: () => freeDiskFraction });
  const notes = app();
  const resource = store.createResource(org, workspace.id, "kv");
  store.createGrant(org, notes.id, resource.id, "NOTES", ["get", "put"], "manual");
  const { process } = store.startProcess(org, notes.id);
  const pending = await store.dispatch(org, process.id, "NOTES", "put", ["k", 1]);
  assert.equal(pending.status, "pending");
  freeDiskFraction = 0;
  assert.deepEqual(pick(await store.dispatch(org, process.id, "NOTES", "put", ["k", 2])), error("disk_full"));
  assert.equal((await store.decideAction(org, pending.actionId, "approve")).state, "denied");
  assert.deepEqual(await store.dispatch(org, process.id, "NOTES", "get", ["k"]), { status: "done", value: null });
});

test("the proposed limit frees slots after a decision, and revocation denies pending actions", async (t) => {
  const { store, org, workspace, app } = fixture(t);
  const notes = app();
  const resource = store.createResource(org, workspace.id, "kv");
  assert.throws(() => store.createGrant(org, notes.id, resource.id, "NOTES", ["put"], "invalid"), {
    message: "Aprobación no válida.",
  });
  const grant = store.createGrant(org, notes.id, resource.id, "NOTES", ["put"], "manual");
  const { process } = store.startProcess(org, notes.id);
  const propose = () => store.dispatch(org, process.id, "NOTES", "put", ["key", 1]);
  for (let i = 0; i < 100; i++) assert.equal((await propose()).status, "pending");
  assert.deepEqual(pick(await propose()), error("action_limit"));
  const [action] = store.listActions(org);
  assert.ok(action);
  await assert.rejects(store.decideAction(org, action.id, "retry"), /Transición/);
  await assert.rejects(store.decideAction(org, action.id, "drop"), /Transición/);
  assert.equal((await store.decideAction(org, action.id, "deny")).state, "denied");
  assert.equal((await propose()).status, "pending");
  assert.equal(store.revokeGrant(org, grant.id).approval, "manual");
  assert.deepEqual(
    store.listActions(org).map(({ state }) => state),
    Array(101).fill("denied"),
  );
  await assert.rejects(store.decideAction(org, action.id, "approve"), /Transición/);
});

test("a failed resource operation becomes failed without an automatic retry", async (t) => {
  const { store, org, workspace, app } = fixture(t);
  const notes = app();
  const resource = store.createResource(org, workspace.id, "kv");
  store.createGrant(org, notes.id, resource.id, "NOTES", ["put"], "manual");
  const { process } = store.startProcess(org, notes.id);
  const pending = await store.dispatch(org, process.id, "NOTES", "put", ["key", "a".repeat(KV_MAX_VALUE_BYTES)]);
  assert.equal(pending.status, "pending");
  assert.equal((await store.decideAction(org, pending.actionId, "approve")).state, "failed");
  assert.equal((await store.decideAction(org, pending.actionId, "approve")).state, "failed");
  assert.deepEqual(
    store
      .listAudit(org)
      .filter(({ subjectId, kind }) => subjectId === pending.actionId && kind === "action.transition")
      .map(({ detail }) => detail),
    [
      { from: null, to: "proposed", reason: "call" },
      { from: "proposed", to: "approved", reason: "approve" },
      { from: "approved", to: "applying", reason: "start" },
      { from: "applying", to: "failed", reason: "limit_exceeded" },
    ],
  );
});

test("guest-visible errors are a code and a short message, never a host path or a stack", async (t) => {
  const { store, org, workspace, app, path } = fixture(t);
  const notes = app();
  const resource = store.createResource(org, workspace.id, "kv");
  store.createGrant(org, notes.id, resource.id, "NOTES", ["get", "put"]);
  const { process } = store.startProcess(org, notes.id);
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec("DROP TABLE kv_entry");
  for (const result of [
    await store.dispatch(org, process.id, "NOTES", "get", ["a"]),
    await store.dispatch(org, process.id, "DB", "get", ["a"]),
  ]) {
    assert.equal(result.status, "error");
    assert.deepEqual(Object.keys(result), ["status", "code", "message"]);
    if (result.status !== "error") continue;
    assert.ok(result.message.length < 80);
    assert.doesNotMatch(result.message, /\/|\\|at |sqlite|kv_entry/i);
  }
  assert.deepEqual(pick(await store.dispatch(org, process.id, "NOTES", "get", ["a"])), error("internal"));
});

test("a capability call commits its effect and its audit event together", async (t) => {
  const { store, org, workspace, app, path } = fixture(t);
  const notes = app();
  const resource = store.createResource(org, workspace.id, "kv");
  store.createGrant(org, notes.id, resource.id, "NOTES", ["get", "put"]);
  const { process } = store.startProcess(org, notes.id);
  const before = store.listAudit(org).length;
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec("CREATE TRIGGER fail_audit BEFORE INSERT ON audit_event BEGIN SELECT RAISE(ABORT, 'audit failed'); END");
  assert.deepEqual(pick(await store.dispatch(org, process.id, "NOTES", "put", ["a", 1])), error("internal"));
  db.exec("DROP TRIGGER fail_audit");
  assert.equal(store.listAudit(org).length, before);
  assert.deepEqual(await store.dispatch(org, process.id, "NOTES", "get", ["a"]), { status: "done", value: null });
  assert.equal(store.listAudit(org).length, before + 1);
});

test("kv refuses a value over its limit and a new key past its key limit", async (t) => {
  const { store, org, workspace, app, path } = fixture(t);
  const notes = app();
  const resource = store.createResource(org, workspace.id, "kv");
  store.createGrant(org, notes.id, resource.id, "NOTES", ["get", "put", "delete", "list"]);
  const { process } = store.startProcess(org, notes.id);
  const call = async (method: string, args: unknown[]) =>
    pick(await store.dispatch(org, process.id, "NOTES", method, args));
  assert.deepEqual(await call("put", ["big", "x".repeat(KV_MAX_VALUE_BYTES)]), error("limit_exceeded"));
  assert.deepEqual(await call("put", ["fits", "x".repeat(KV_MAX_VALUE_BYTES - 2)]), { status: "done", value: null });
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  const insert = db.prepare("INSERT INTO kv_entry (org_id, resource_id, key, value) VALUES (?, ?, ?, '1')");
  db.exec("BEGIN");
  for (let key = 1; key < KV_MAX_KEYS; key++) insert.run(org, resource.id, `k${key}${"\u0001".repeat(80)}`);
  db.exec("COMMIT");
  assert.deepEqual(await call("put", ["one-too-many", 1]), error("limit_exceeded"));
  assert.deepEqual(await call("put", [`k1${"\u0001".repeat(80)}`, 2]), { status: "done", value: null });
  assert.deepEqual(await call("delete", [`k1${"\u0001".repeat(80)}`]), { status: "done", value: true });
  assert.deepEqual(await call("put", ["one-too-many", 1]), { status: "done", value: null });
  assert.deepEqual(await call("get", ["big"]), { status: "done", value: null });
  const listed: string[] = [];
  let page: JsonValue[] = [];
  for (;;) {
    const result = await call("list", page);
    assert.equal(result.status, "done");
    const { keys, next } = (result as unknown as { value: { keys: string[]; next: string | null } }).value;
    assert.ok(Buffer.byteLength(JSON.stringify(keys)) < KV_LIST_PAGE_BYTES + 2);
    listed.push(...keys);
    if (next === null) break;
    page = [next];
  }
  assert.equal(new Set(listed).size, KV_MAX_KEYS);
  const otherOrg = store.createOrg() as OrgId;
  assert.deepEqual(
    pick(await store.dispatch(otherOrg, process.id, "NOTES", "get", ["fits"])),
    error("unknown_process"),
  );
});

test("an audit event without detail keeps the hash it had before the detail column", (t) => {
  const { store, org } = fixture(t);
  const [event] = store.listAudit(org);
  assert.ok(event && !("detail" in event));
  const { orgId, sequence, at, kind, subjectId, previousHash } = event;
  assert.equal(event.hash, sha256(JSON.stringify({ orgId, sequence, at, kind, subjectId, previousHash })));
});

const person = (userId: string, level: "owner" | "user" | "reader" = "owner"): InvocationActor => ({
  kind: "person",
  userId: userId as UserId,
  level,
});

test("every capability audit event names the actor of its invocation", async (t) => {
  const { store, org, workspace, app } = fixture(t);
  const notes = app();
  const resource = store.createResource(org, workspace.id, "kv");
  store.createGrant(org, notes.id, resource.id, "NOTES", ["get", "put"]);
  const { process } = store.startProcess(org, notes.id);
  const ana = person("user-ana");
  const luz = person("user-luz", "user");
  await store.dispatch(org, process.id, "NOTES", "put", ["a", 1], ana);
  await store.dispatch(org, process.id, "NOTES", "get", ["a"], luz);
  await store.dispatch(org, process.id, "NOTES", "get", ["a"], { kind: "lifecycle" });
  await store.dispatch(org, process.id, "NOTES", "get", ["a"], {
    kind: "flow",
    flowId: "flow-1",
    version: 3,
    runId: "run-9",
    stepId: "step-2",
  });
  store.recordCapabilityRefusal(org, process.id, "NOTES", "get", "rate_limited", ana);
  const calls = store.listAudit(org).filter((event) => event.kind === "capability.call");
  assert.deepEqual(
    calls.map((event) => [event.actorId, (event.detail as { actor: unknown }).actor]),
    [
      ["user-ana", ana],
      ["user-luz", luz],
      ["kernel", { kind: "lifecycle" }],
      ["flow:flow-1", { kind: "flow", flowId: "flow-1", version: 3, runId: "run-9", stepId: "step-2" }],
      ["user-ana", ana],
    ],
  );
  assert.equal(store.verifyAudit(org).verified, store.listAudit(org).length, "the hash chain still verifies");
});

test("a call with no actor argument is attributed to the local owner", async (t) => {
  const { store, org, workspace, app } = fixture(t);
  const notes = app();
  const resource = store.createResource(org, workspace.id, "kv");
  store.createGrant(org, notes.id, resource.id, "NOTES", ["get"]);
  const { process } = store.startProcess(org, notes.id);
  await store.dispatch(org, process.id, "NOTES", "get", ["a"]);
  const [call] = store.listAudit(org).filter((event) => event.kind === "capability.call");
  assert.equal(call?.actorId, "local-owner");
  assert.ok(call);
  assert.deepEqual((call.detail as { actor: unknown }).actor, LOCAL_OWNER);
  assert.deepEqual(LOCAL_OWNER, { kind: "person", userId: "local-owner", level: "owner" });
});

test("an approved write keeps the actor that proposed it, not the person who approved it", async (t) => {
  const { store, org, workspace, app } = fixture(t);
  const notes = app();
  const resource = store.createResource(org, workspace.id, "kv");
  store.createGrant(org, notes.id, resource.id, "NOTES", ["put"], "manual");
  const { process } = store.startProcess(org, notes.id);
  const ana = person("user-ana");
  const luz = person("user-luz", "user");
  const first = await store.dispatch(org, process.id, "NOTES", "put", ["a", 1], ana);
  const second = await store.dispatch(org, process.id, "NOTES", "put", ["b", 2], luz);
  assert.equal(first.status, "pending");
  assert.equal(second.status, "pending");
  if (first.status !== "pending" || second.status !== "pending") return;
  assert.equal((await store.decideAction(org, second.actionId, "approve")).state, "applied");
  assert.equal((await store.decideAction(org, first.actionId, "approve")).state, "applied");
  const applied = store
    .listAudit(org)
    .filter((event) => event.kind === "capability.call" && (event.detail as { status: string }).status === "done");
  assert.deepEqual(
    applied.map((event) => [(event.detail as { actionId: string }).actionId, event.actorId]),
    [
      [second.actionId, "user-luz"],
      [first.actionId, "user-ana"],
    ],
  );
  assert.ok(applied.every((event) => writeSet(event.detail)?.entries[0]?.kind === "kv-key"));
  assert.ok(applied[1]);
  assert.deepEqual((applied[1].detail as { actor: unknown }).actor, ana);
  const proposals = store.listAudit(org).filter((event) => event.kind === "capability.call");
  assert.ok(
    proposals
      .filter((event) => (event.detail as { status: string }).status === "pending")
      .every((event) => writeSet(event.detail) === undefined),
  );
  assert.equal(proposals.filter((event) => (event.detail as { status: string }).status === "pending").length, 2);
  assert.deepEqual(
    proposals.filter((event) => (event.detail as { status: string }).status === "pending").map((e) => e.actorId),
    ["user-ana", "user-luz"],
    "the proposal call names its actor too",
  );
});

test("recovery applies an approved write with the actor of its proposal", async (t) => {
  const { store, org, workspace, app, path } = fixture(t);
  const notes = app();
  const resource = store.createResource(org, workspace.id, "kv");
  store.createGrant(org, notes.id, resource.id, "NOTES", ["put"], "manual");
  const { process } = store.startProcess(org, notes.id);
  const ana = person("user-ana");
  const pending = await store.dispatch(org, process.id, "NOTES", "put", ["a", 1], ana);
  assert.equal(pending.status, "pending");
  if (pending.status !== "pending") return;
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.prepare("UPDATE action SET state = 'approved' WHERE id = ?").run(pending.actionId);
  await store.recoverActions();
  const applied = store
    .listAudit(org)
    .filter((event) => event.kind === "capability.call" && (event.detail as { status: string }).status === "done");
  assert.deepEqual(
    applied.map((event) => event.actorId),
    ["user-ana"],
  );
});

const BEFORE_ACTION_ACTOR = 19;

test("upgrading gives each stored action the owner of its workspace as its actor", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  migrate(db, BEFORE_ACTION_ACTOR);
  db.exec(`
    INSERT INTO org (org_id) VALUES ('org');
    INSERT INTO user (org_id, id, issuer, subject, email, role) VALUES ('org', 'owner', 'iss', 'sub', 'o@example.test', 'member');
    INSERT INTO workspace (org_id, id, name, owner_id) VALUES ('org', 'ws', 'Taller', 'owner'), ('org', 'local', 'Local', NULL);
    INSERT INTO bundle (org_id, id, manifest, local_owner) VALUES ('org', 'bundle', '{}', 0);
    INSERT INTO app (org_id, id, name, workspace_id, bundle_id, runtime) VALUES
      ('org', 'app', 'App', 'ws', 'bundle', 'container'), ('org', 'app-local', 'Local', 'local', 'bundle', 'container');
    INSERT INTO resource (org_id, id, workspace_id, type) VALUES ('org', 'res', 'ws', 'kv'), ('org', 'res-local', 'local', 'kv');
    INSERT INTO capability_grant (org_id, id, app_id, resource_id, binding, methods, revoked_at, approval) VALUES
      ('org', 'grant', 'app', 'res', 'NOTES', '["put"]', NULL, 'manual'),
      ('org', 'grant-local', 'app-local', 'res-local', 'NOTES', '["put"]', NULL, 'manual');
    INSERT INTO process (org_id, id, app_id, state) VALUES ('org', 'proc', 'app', 'stopped'), ('org', 'proc-local', 'app-local', 'stopped');
    INSERT INTO action (org_id, id, grant_id, process_id, method, args, state) VALUES
      ('org', 'a1', 'grant', 'proc', 'put', '["k",1]', 'proposed'),
      ('org', 'a2', 'grant-local', 'proc-local', 'put', '["k",2]', 'proposed');
  `);
  assert.ok(
    !db
      .prepare("PRAGMA table_info(action)")
      .all()
      .some((column) => column.name === "actor"),
  );
  migrate(db);
  const actors = db.prepare("SELECT id, actor FROM action ORDER BY id").all();
  assert.deepEqual(
    actors.map(({ id, actor }) => [id, JSON.parse(actor as string)]),
    [
      ["a1", { kind: "person", userId: "owner", level: "owner" }],
      ["a2", LOCAL_OWNER],
    ],
  );
});

function kvApp(
  store: Store,
  org: OrgId,
  workspaceId: Parameters<Store["createResource"]>[1],
  app: { id: string },
  approval: "auto" | "manual" = "auto",
) {
  const resource = store.createResource(org, workspaceId, "kv");
  store.createGrant(org, app.id, resource.id, "NOTES", ["get", "put", "delete"], approval);
  return store.startProcess(org, app.id).process;
}

const refusals = (store: Store, org: OrgId, code: string) =>
  store
    .listAudit(org)
    .filter((event) => event.kind === "capability.call" && (event.detail as { code?: string }).code === code);

test("a write during a reader's invocation is refused with read_only_caller, and the same write by the owner succeeds", async (t) => {
  const { store, org, workspace, app } = fixture(t);
  const process = kvApp(store, org, workspace.id, app());
  const luz = person("user-luz", "reader");
  assert.deepEqual(
    pick(await store.dispatch(org, process.id, "NOTES", "put", ["a", 1], luz)),
    error("read_only_caller"),
  );
  assert.deepEqual(
    pick(await store.dispatch(org, process.id, "NOTES", "delete", ["a"], luz)),
    error("read_only_caller"),
  );
  assert.deepEqual(await store.dispatch(org, process.id, "NOTES", "get", ["a"], luz), { status: "done", value: null });
  const [refused] = refusals(store, org, "read_only_caller");
  assert.equal(refused?.actorId, "user-luz", "the refusal has an audit event that names the reader");
  assert.equal(refusals(store, org, "read_only_caller").length, 2);
  // Control: the same write in an owner POST operation, which is not read-only.
  assert.deepEqual(await store.dispatch(org, process.id, "NOTES", "put", ["a", 1], person("user-ana")), {
    status: "done",
    value: null,
  });
  assert.deepEqual(await store.dispatch(org, process.id, "NOTES", "get", ["a"]), { status: "done", value: 1 });
});

test("a reader's write on a grant with manual approval is refused and proposes no action", async (t) => {
  const { store, org, workspace, app } = fixture(t);
  const process = kvApp(store, org, workspace.id, app(), "manual");
  const luz = person("user-luz", "reader");
  assert.deepEqual(
    pick(await store.dispatch(org, process.id, "NOTES", "put", ["a", 1], luz)),
    error("read_only_caller"),
  );
  assert.deepEqual(store.listActions(org), [], "a read-only call never proposes an action");
  assert.equal(store.listAudit(org).filter((event) => event.kind === "action.transition").length, 0);
  // Control: the owner's write on the same grant proposes an action.
  const pending = await store.dispatch(org, process.id, "NOTES", "put", ["a", 1], person("user-ana"));
  assert.equal(pending.status, "pending");
  assert.equal(store.listActions(org).length, 1);
});

test("a write in the owner's view is refused, because rendering is read-only for every actor", async (t) => {
  const { store, org, workspace, app } = fixture(t);
  const process = kvApp(store, org, workspace.id, app());
  const ana = person("user-ana");
  assert.deepEqual(
    pick(await store.dispatch(org, process.id, "NOTES", "put", ["a", 1], ana, { readOnly: true })),
    error("read_only_caller"),
  );
  assert.deepEqual(await store.dispatch(org, process.id, "NOTES", "get", ["a"], ana, { readOnly: true }), {
    status: "done",
    value: null,
  });
  // Control: the same owner and the same write, outside a view.
  assert.deepEqual(await store.dispatch(org, process.id, "NOTES", "put", ["a", 1], ana), {
    status: "done",
    value: null,
  });
  assert.deepEqual(await store.dispatch(org, process.id, "NOTES", "get", ["a"], ana, { readOnly: true }), {
    status: "done",
    value: 1,
  });
});

test("a person who lapsed gets the denial of the route's decision before a write, and a person who did not writes", async (t) => {
  const { store, org, workspace, app } = fixture(t);
  const process = kvApp(store, org, workspace.id, app());
  const luz = person("user-luz", "user");
  const denial = { status: "denied", code: "access_revoked", message: "Ya no tienes acceso." } as const;
  let decision: AccessDecision = { status: "allowed", level: "user" };
  const access = () => decision;
  assert.deepEqual(await store.dispatch(org, process.id, "NOTES", "put", ["a", 1], luz, { access }), {
    status: "done",
    value: null,
  });
  decision = denial;
  assert.deepEqual(await store.dispatch(org, process.id, "NOTES", "put", ["a", 2], luz, { access }), {
    status: "error",
    code: "access_revoked",
    message: "Ya no tienes acceso.",
  });
  assert.deepEqual(await store.dispatch(org, process.id, "NOTES", "get", ["a"]), { status: "done", value: 1 });
  assert.equal(refusals(store, org, "access_revoked").length, 1, "the denial has an audit event");
  // A level that fell to reader makes the next write read-only.
  decision = { status: "allowed", level: "reader" };
  assert.deepEqual(
    pick(await store.dispatch(org, process.id, "NOTES", "put", ["a", 3], luz, { access })),
    error("read_only_caller"),
  );
});

test("a shared KV put advances both sequences and keeps the key out of audit", async (t) => {
  const { store, org, workspace, app, path } = fixture(t, { freeDiskFraction: () => 1 });
  const writer = app();
  const reader = app("Otra");
  const resource = store.createResource(org, workspace.id, "kv");
  store.createGrant(org, writer.id, resource.id, "KV", ["put"]);
  store.createGrant(org, reader.id, resource.id, "KV", ["get"]);
  const { process } = store.startProcess(org, writer.id);
  const key = "private-kv-key";
  const event = () =>
    store
      .listAudit(org)
      .filter(({ kind }) => kind === "capability.call")
      .at(-1)?.detail;
  const write = (readOnly: boolean) =>
    store.dispatch(org, process.id, "KV", "put", [key, 1], LOCAL_OWNER, { readOnly });

  assert.deepEqual(pick(await write(true)), error("read_only_caller"));
  assert.ok(!Object.hasOwn(event() as object, "writeSet"));
  assert.deepEqual(await write(false), { status: "done", value: null });
  assert.ok(Object.hasOwn(event() as object, "writeSet"), "the accepted write has a write set");
  assert.ok(!JSON.stringify(event()).includes(key));

  const db = new DatabaseSync(path, { readOnly: true });
  t.after(() => db.close());
  assert.equal(db.prepare("SELECT change_sequence FROM resource WHERE id = ?").get(resource.id)?.change_sequence, 1);
  assert.equal(db.prepare("SELECT change_sequence FROM app WHERE id = ?").get(writer.id)?.change_sequence, 3);
  assert.equal(db.prepare("SELECT change_sequence FROM app WHERE id = ?").get(reader.id)?.change_sequence, 1);
});

function writeSet(detail: unknown): ChangeSet | undefined {
  return (detail as { writeSet?: ChangeSet } | undefined)?.writeSet;
}

test("KV get, list, put and delete match by resource and keep stable hashes across a reopen", async (t) => {
  const { path, store, org, workspace, app } = fixture(t, { freeDiskFraction: () => 1 });
  const notes = app();
  const alpha = store.createResource(org, workspace.id, "kv");
  const beta = store.createResource(org, workspace.id, "kv");
  for (const [binding, resource] of [
    ["A", alpha],
    ["B", beta],
  ] as const) {
    store.createGrant(org, notes.id, resource.id, binding, ["put", "get", "delete", "list"]);
  }
  const { process } = store.startProcess(org, notes.id);
  const auditWrite = (active: Store) =>
    writeSet(active.listAudit(org).findLast(({ kind }) => kind === "capability.call")?.detail);
  const read = async (binding: string, method: string, args: JsonValue[]) => {
    const reads = new ChangeSetBuilder(org, notes.id);
    assert.equal((await store.dispatch(org, process.id, binding, method, args, LOCAL_OWNER, { reads })).status, "done");
    assert.equal(auditWrite(store), undefined);
    return reads.seal();
  };
  const key = ["shared-name"];
  const getA = await read("A", "get", key);
  const getB = await read("B", "get", key);
  const listA = await read("A", "list", []);
  assert.equal(listA.entries[0]?.kind, "kv-resource");
  assert.notDeepEqual(getA.entries, getB.entries);
  const hashOf = (entries: readonly { kind: string; hash?: string }[]) => entries.map((entry) => entry.hash);
  assert.ok(hashOf(getA.entries)[0], "a kv key read records a hash");
  assert.notEqual(hashOf(getA.entries)[0], hashOf(getB.entries)[0], "one key in two resources has two hashes");
  assert.equal((await store.dispatch(org, process.id, "A", "put", [...key, 1])).status, "done");
  const putA = auditWrite(store);
  assert.ok(putA);
  assert.deepEqual(putA.entries, getA.entries);
  assert.ok(meets(putA, getA));
  assert.ok(meets(putA, listA));
  assert.ok(!meets(putA, getB));
  const reopened = new Store(path, { freeDiskFraction: () => 1 });
  t.after(() => reopened.close());
  assert.deepEqual(await reopened.dispatch(org, process.id, "A", "delete", key), { status: "done", value: true });
  assert.deepEqual(auditWrite(reopened)?.entries, putA.entries);
});

test("read sets collapse only when they exceed 1000 distinct entries and are immutable after sealing", async (t) => {
  const { store, org, workspace, app } = fixture(t, { freeDiskFraction: () => 1 });
  const notes = app();
  const resource = store.createResource(org, workspace.id, "kv");
  store.createGrant(org, notes.id, resource.id, "KV", ["get"]);
  const { process } = store.startProcess(org, notes.id);
  const collect = async (count: number) => {
    const reads = new ChangeSetBuilder(org, notes.id);
    for (let i = 0; i < count; i++) {
      assert.equal(
        (await store.dispatch(org, process.id, "KV", "get", [String(i)], LOCAL_OWNER, { reads })).status,
        "done",
      );
    }
    const sealed = reads.seal();
    reads.add({ kind: "app" });
    assert.equal(reads.seal(), sealed);
    assert.ok(Object.isFrozen(sealed.entries));
    return sealed.entries;
  };
  assert.equal((await collect(1000)).length, 1000);
  assert.deepEqual(await collect(1001), [{ kind: "kv-resource", resourceId: resource.id }]);
});

test("grants, process restarts and init writes carry lifecycle change sets", async (t) => {
  const { store, org, workspace, app } = fixture(t, { freeDiskFraction: () => 1 });
  const notes = app();
  const resource = store.createResource(org, workspace.id, "kv");
  const grant = store.createGrant(org, notes.id, resource.id, "KV", ["put"]);
  const { process } = store.startProcess(org, notes.id);
  assert.equal((await store.dispatch(org, process.id, "KV", "put", ["key", 1], { kind: "lifecycle" })).status, "done");
  store.endProcess(org, process.id, "stopped");
  store.startProcess(org, notes.id);
  store.revokeGrant(org, grant.id);
  const events = store
    .listAudit(org)
    .filter(({ kind }) => ["grant.create", "grant.revoke", "process.start", "capability.call"].includes(kind));
  assert.deepEqual(
    events.map(({ kind, detail }) => [
      kind,
      (detail as { lifecycle?: boolean }).lifecycle,
      writeSet(detail)?.entries[0]?.kind,
    ]),
    [
      ["grant.create", true, "app"],
      ["process.start", true, "app"],
      ["capability.call", true, "kv-key"],
      ["process.start", true, "app"],
      ["grant.revoke", true, "app"],
    ],
  );
});
