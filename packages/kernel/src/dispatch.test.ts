import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { CallResult, JsonValue, OrgId, ProcessId } from "../../protocol/src/index.ts";
import { sha256 } from "../../protocol/src/index.ts";
import { KV_LIST_PAGE_BYTES, KV_MAX_KEYS, KV_MAX_VALUE_BYTES } from "./resources.ts";
import { Store, type StoreOptions } from "./store.ts";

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
  assert.deepEqual(calls[0]?.detail, { binding: "NOTES", method: "put", status: "done" });
  assert.deepEqual(calls.at(-1)?.detail, { binding: "NOTES", method: "get", status: "error", code: "process_stopped" });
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
