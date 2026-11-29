import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { MAX_BUNDLE_BYTES, MAX_FILE_BYTES } from "../../protocol/src/bundle.ts";
import { policyBounds } from "./policy.ts";
import { Store } from "./store.ts";

function fixture(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(homedir(), ".agos-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "control.sqlite");
  const store = new Store(path);
  t.after(() => store.close());
  return { path, store, org: store.createOrg() };
}

const bytes = Uint8Array.of(0, 255);
const file = { path: "main.js", bytes };
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

test("the environment and admins cannot set memory below Docker's 6 MiB minimum", (t) => {
  const { store, org } = fixture(t);
  const minimum = 6 * 1024 * 1024;
  assert.throws(
    () => policyBounds({ AGOS_MAX_PROCESS_MEMORY_BYTES: String(minimum - 1) }),
    /MEMORY_BYTES no es válido/,
  );
  assert.equal(policyBounds({ AGOS_MAX_PROCESS_MEMORY_BYTES: String(minimum) }).maximum.memoryBytes, minimum);
  assert.throws(() => store.setLimit(org, "memoryBytes", minimum - 1), /fuera de los límites/);
  assert.deepEqual(store.setLimit(org, "memoryBytes", minimum), { name: "memoryBytes", value: minimum });
});

test("verifies intact and rehashed chains, but rejects a cut or replaced checkpoint", (t) => {
  const { store, org, path } = fixture(t);
  store.createWorkspace(org, "Taller");
  const checkpoint = store.auditCheckpoint(org);
  assert.ok(checkpoint);
  assert.deepEqual(store.verifyAudit(org, checkpoint), { verified: 2 });
  using db = new DatabaseSync(path);
  const [first, tail] = store.listAudit(org);
  assert.ok(first && tail);
  const { hash: _hash, ...body } = tail;
  const { hash: _headHash, ...head } = first;
  db.prepare("UPDATE audit_event SET subject_id = ? WHERE sequence = 1").run("replacement");
  assert.throws(() => store.verifyAudit(org), /no válido: 1/);
  const rehashed = hash(JSON.stringify({ ...head, subjectId: "replacement" }));
  db.prepare("UPDATE audit_event SET hash = ? WHERE sequence = 1").run(rehashed);
  db.prepare("UPDATE audit_event SET previous_hash = ?, hash = ? WHERE sequence = 2").run(
    rehashed,
    hash(JSON.stringify({ ...body, previousHash: rehashed })),
  );
  assert.deepEqual(store.verifyAudit(org), { verified: 2 });
  assert.throws(() => store.verifyAudit(org, checkpoint), /no válido: 2/);
  db.exec("DELETE FROM audit_event WHERE sequence = 2");
  assert.deepEqual(store.verifyAudit(org), { verified: 1 });
  assert.throws(() => store.verifyAudit(org, checkpoint), /evento de auditoría 2/);
});

test("retention anchors an expired prefix and rolls back if its audit insert fails", (t) => {
  const { store, org, path } = fixture(t);
  store.setRetention(org, 30);
  using db = new DatabaseSync(path);
  const [first, second] = store.listAudit(org);
  assert.ok(first && second);
  const { hash: _firstHash, ...firstBody } = first;
  const { hash: _secondHash, ...secondBody } = second;
  const at = new Date(Date.now() - 31 * 86_400_000).toISOString();
  const anchor = hash(JSON.stringify({ ...firstBody, at }));
  const secondHash = hash(JSON.stringify({ ...secondBody, previousHash: anchor }));
  db.prepare("UPDATE audit_event SET at = ?, hash = ? WHERE sequence = 1").run(at, anchor);
  db.prepare("UPDATE audit_event SET previous_hash = ?, hash = ? WHERE sequence = 2").run(anchor, secondHash);
  db.exec(`CREATE TRIGGER fail_prune BEFORE INSERT ON audit_event
    WHEN NEW.kind = 'admin.audit_prune' BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`);
  assert.throws(() => store.pruneAudit(org), /audit unavailable/);
  assert.equal(db.prepare("SELECT count(*) AS total FROM audit_anchor").get()?.total, 0);
  assert.deepEqual(store.verifyAudit(org), { verified: 2 });
  db.exec("DROP TRIGGER fail_prune");
  assert.deepEqual(store.pruneAudit(org), { removed: 1 });
  assert.deepEqual(store.verifyAudit(org, { sequence: 2, hash: secondHash }), { verified: 2 });
  assert.throws(() => store.verifyAudit(org, { sequence: 1, hash: anchor }), /evento de auditoría 1/);
  assert.deepEqual(
    store.listAudit(org).map((event) => [event.sequence, event.kind]),
    [
      [2, "admin.retention"],
      [3, "admin.audit_prune"],
    ],
  );
  assert.equal(store.listAudit(org)[0]?.previousHash, anchor);
  assert.equal(db.prepare("SELECT hash FROM audit_anchor").get()?.hash, anchor);
});

test("retention checks the expired prefix without verifying the retained tail", (t) => {
  const { store, org, path } = fixture(t);
  store.setRetention(org, 30);
  using db = new DatabaseSync(path);
  const [first] = store.listAudit(org);
  assert.ok(first);
  const { hash: _firstHash, ...firstBody } = first;
  const at = new Date(Date.now() - 31 * 86_400_000).toISOString();
  db.prepare("UPDATE audit_event SET at = ? WHERE sequence = 1").run(at);
  assert.throws(() => store.pruneAudit(org), /no válido: 1/);
  const anchor = hash(JSON.stringify({ ...firstBody, at }));
  db.prepare("UPDATE audit_event SET hash = ? WHERE sequence = 1").run(anchor);
  db.prepare("UPDATE audit_event SET previous_hash = ?, detail = ? WHERE sequence = 2").run(
    anchor,
    JSON.stringify({ days: 31 }),
  );
  assert.deepEqual(store.pruneAudit(org), { removed: 1 });
  assert.throws(() => store.verifyAudit(org), /no válido: 2/);
});

test("disabled grants resume and only successful capability reads leave observations", async (t) => {
  const { store, org } = fixture(t);
  const workspace = store.createWorkspace(org, "Taller");
  const app = store.createApp(org, "Notas", workspace.id, store.uploadBundle(org, file.path, [file]).id, "container");
  const resource = store.createResource(org, workspace.id, "kv");
  const grant = store.createGrant(org, app.id, resource.id, "KV", ["get", "put"]);
  const { process } = store.startProcess(org, app.id);
  store.setResourceType(org, "kv", false);
  assert.throws(() => store.createGrant(org, app.id, resource.id, "NEW", ["get"]), /desactivado/);
  const refused = await store.dispatch(org, process.id, "KV", "get", ["key"]);
  assert.equal(refused.status === "error" && refused.code, "resource_disabled");
  store.setResourceType(org, "kv", true);
  assert.deepEqual(await store.dispatch(org, process.id, "KV", "put", ["key", 7]), { status: "done", value: null });
  assert.deepEqual(await store.dispatch(org, process.id, "KV", "get", ["key"]), { status: "done", value: 7 });
  assert.deepEqual(store.listObservations(org), [
    {
      sequence: store.auditCheckpoint(org)?.sequence,
      processId: process.id,
      grantId: grant.id,
      resourceId: resource.id,
    },
  ]);
});

test("observations page by audit sequence and expire with their audit events", async (t) => {
  const { store, org, path } = fixture(t);
  const workspace = store.createWorkspace(org, "Taller");
  const app = store.createApp(org, "Notas", workspace.id, store.uploadBundle(org, file.path, [file]).id, "container");
  const resource = store.createResource(org, workspace.id, "kv");
  store.createGrant(org, app.id, resource.id, "KV", ["get"]);
  const { process } = store.startProcess(org, app.id);
  store.setRetention(org, 30);
  await store.dispatch(org, process.id, "KV", "get", ["uno"]);
  await store.dispatch(org, process.id, "KV", "get", ["dos"]);
  const [first, second] = store.listObservations(org);
  assert.ok(first && second);
  assert.deepEqual(store.listObservations(org, { limit: 1 }), [first]);
  assert.deepEqual(store.listObservations(org, { after: first.sequence, limit: 1 }), [second]);
  assert.deepEqual(store.listObservations(org, { after: second.sequence }), []);
  assert.throws(() => store.listObservations(org, { limit: 1001 }), /Página de observaciones no válida/);
  const now = Date.now() + 31 * 86_400_000;
  using db = new DatabaseSync(path);
  db.exec(`CREATE TRIGGER fail_prune BEFORE INSERT ON audit_event
    WHEN NEW.kind = 'admin.audit_prune' BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`);
  assert.throws(() => store.pruneAudit(org, now), /audit unavailable/);
  assert.deepEqual(store.listObservations(org), [first, second]);
  db.exec("DROP TRIGGER fail_prune");
  assert.equal(store.pruneAudit(org, now).removed, second.sequence);
  assert.deepEqual(store.listObservations(org), []);
  await store.dispatch(org, process.id, "KV", "get", ["tres"]);
  assert.equal(store.listObservations(org, { after: second.sequence })[0]?.sequence, second.sequence + 2);
});

test("a failed audit insert rolls back the resource policy change", (t) => {
  const { store, org, path } = fixture(t);
  const workspace = store.createWorkspace(org, "Taller");
  const app = store.createApp(org, "Notas", workspace.id, store.uploadBundle(org, file.path, [file]).id, "container");
  const resource = store.createResource(org, workspace.id, "kv");
  using db = new DatabaseSync(path);
  db.exec(`CREATE TRIGGER fail_admin_audit BEFORE INSERT ON audit_event
    WHEN NEW.kind = 'admin.resource_type' BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`);
  assert.throws(() => store.setResourceType(org, "kv", false), /audit unavailable/);
  assert.ok(store.createGrant(org, app.id, resource.id, "KV", ["get"]));
});

test("sessions and API tokens are valid only for their org and configured issuer", (t) => {
  const { store, org } = fixture(t);
  const otherOrg = store.createOrg();
  const issuer = "https://issuer.example.test";
  const session = store.identity.signIn(org, issuer, "subject", "member@example.test", "member", Date.now() + 60_000);
  const user = store.identity.authenticate(org, issuer, "session", session);
  assert.ok(user);
  const { token } = store.identity.createToken(user, "terminal", 60);
  for (const [kind, value] of [
    ["session", session],
    ["api_token", token],
  ] as const) {
    assert.equal(store.identity.authenticate(org, issuer, kind, value)?.id, user.id);
    assert.equal(store.identity.authenticate(otherOrg, issuer, kind, value), undefined);
    assert.equal(store.identity.authenticate(org, "https://other.example.test", kind, value), undefined);
  }
});

test("stores a byte-sorted, immutable bundle and keeps an audit chain across restarts", (t) => {
  const { path, store, org } = fixture(t);
  const workspace = store.createWorkspace(org, "Taller");
  const files = [{ path: "\u{10000}", bytes }, { path: "\ue000", bytes }, file];
  const bundle = store.uploadBundle(org, file.path, files);
  const manifest = JSON.stringify({
    entry: file.path,
    files: [file.path, "\ue000", "\u{10000}"].map((path) => [path, hash(bytes)]),
  });
  assert.equal(bundle.id, hash(manifest));
  assert.deepEqual(store.uploadBundle(org, file.path, files.toReversed()), bundle);
  const app = store.createApp(org, "Notas", workspace.id, bundle.id, "container");
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  assert.equal(db.prepare("SELECT count(*) AS count FROM bundle").get()?.count, 1);
  assert.equal(db.prepare("SELECT count(*) AS count FROM bundle_file").get()?.count, 3);
  assert.equal(db.prepare("SELECT count(*) AS count FROM blob").get()?.count, 1);
  assert.equal(db.prepare("SELECT manifest FROM bundle").get()?.manifest, manifest);
  const reopened = new Store(path);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.listWorkspaces(org), [workspace]);
  assert.deepEqual(reopened.listApps(org), [app]);
  const events = reopened.listAudit(org);
  assert.deepEqual(
    events.map((event) => event.kind),
    ["org.create", "workspace.create", "bundle.upload", "bundle.upload", "app.create"],
  );
  let previous: string | null = null;
  for (const { hash: current, ...body } of events) {
    assert.equal(body.previousHash, previous);
    assert.equal(current, hash(JSON.stringify(body)));
    previous = current;
  }
});

test("refuses invalid paths and invalid bundles without storing any part of them", (t) => {
  const { path, store, org } = fixture(t);
  for (const hostile of ["", "/root.js", "C:/root.js", "a/./b", "a/../b", "a//b", "a\\b", "a\0b"]) {
    assert.throws(() => store.uploadBundle(org, file.path, [file, { path: hostile, bytes }]), /ruta/i);
    assert.throws(() => store.uploadBundle(org, hostile, [file]), /ruta/i);
  }
  assert.throws(() => store.uploadBundle(org, "missing.js", [file]), /entrada/i);
  assert.throws(() => store.uploadBundle(org, file.path, [file, file]), /duplicada/i);
  const largeFile = new Uint8Array(MAX_FILE_BYTES + 1);
  assert.throws(() => store.uploadBundle(org, file.path, [{ ...file, bytes: largeFile }]), /archivo/i);
  const fullFile = new Uint8Array(MAX_FILE_BYTES);
  const largeBundle = Array.from({ length: Math.floor(MAX_BUNDLE_BYTES / MAX_FILE_BYTES) + 1 }, (_, i) => ({
    path: `${i}.js`,
    bytes: fullFile,
  }));
  assert.throws(() => store.uploadBundle(org, "0.js", largeBundle), /bundle/i);
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  for (const table of ["bundle", "bundle_file", "blob"]) {
    assert.equal(db.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count, 0);
  }
  assert.deepEqual(
    store.listAudit(org).map((event) => event.kind),
    ["org.create"],
  );
});

test("refuses cross-org references even when a bundle id is shared by two orgs", (t) => {
  const { store, org } = fixture(t);
  const other = store.createOrg();
  const workspace = store.createWorkspace(org, "Taller");
  const foreignWorkspace = store.createWorkspace(other, "Otro taller");
  const foreignBundle = store.uploadBundle(other, file.path, [file]);
  assert.throws(() => store.createApp(org, "Notas", workspace.id, foreignBundle.id, "isolate"), /bundle/i);
  const bundle = store.uploadBundle(org, file.path, [file]);
  assert.equal(bundle.id, foreignBundle.id);
  assert.throws(() => store.createApp(org, "Notas", foreignWorkspace.id, bundle.id, "isolate"), /workspace/i);
  assert.deepEqual(store.listApps(org), []);
  assert.deepEqual(store.listWorkspaces(org), [workspace]);
  const app = store.createApp(org, "Notas", workspace.id, bundle.id, "isolate");
  assert.deepEqual(store.listApps(org), [app]);
  assert.deepEqual(store.listApps(other), []);
  assert.deepEqual(
    store.listAudit(other).map((event) => event.kind),
    ["org.create", "workspace.create", "bundle.upload"],
  );
});

test("rolls back a mutation when the audit insert fails", (t) => {
  const { path, store, org } = fixture(t);
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec("CREATE TRIGGER reject_audit BEFORE INSERT ON audit_event BEGIN SELECT RAISE(ABORT, 'no audit'); END");
  assert.throws(() => store.createWorkspace(org, "Taller"), /no audit/);
  assert.deepEqual(store.listWorkspaces(org), []);
  assert.deepEqual(
    store.listAudit(org).map((event) => event.kind),
    ["org.create"],
  );
  db.exec("DROP TRIGGER reject_audit");
  assert.equal(store.createWorkspace(org, "Taller").name, "Taller");
});

test("enforces workspace and host process limits and records process exit reason", (t) => {
  const dir = mkdtempSync(join(homedir(), ".agos-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, "control.sqlite"), {
    limits: { workspaceProcesses: 2, hostProcesses: 3 },
  });
  t.after(() => store.close());

  const org = store.createOrg();
  const ws1 = store.createWorkspace(org, "Uno");
  const ws2 = store.createWorkspace(org, "Dos");
  const bundle = store.uploadBundle(org, file.path, [file]);
  const app1 = store.createApp(org, "App1", ws1.id, bundle.id, "container");
  const app2 = store.createApp(org, "App2", ws2.id, bundle.id, "container");

  const p1 = store.startProcess(org, app1.id).process;
  const p2 = store.startProcess(org, app1.id).process;
  assert.equal(store.getProcess(org, p1.id)?.state, "running");
  assert.equal(store.getProcess(org, p1.id)?.exitReason, null);
  assert.throws(() => store.startProcess(org, app1.id), /procesos del workspace/i);

  // Another workspace can still start up to the host limit (3 total).
  const p3 = store.startProcess(org, app2.id).process;
  assert.throws(() => store.startProcess(org, app2.id), /procesos del host/i);

  // Ending a process records its exit_reason and frees both workspace and host slots.
  store.endProcess(org, p1.id, "oom");
  assert.deepEqual(store.getProcess(org, p1.id), {
    id: p1.id,
    appId: app1.id,
    state: "stopped",
    exitReason: "oom",
  });
  const p4 = store.startProcess(org, app1.id).process;
  assert.equal(store.getProcess(org, p4.id)?.state, "running");
  store.endProcess(org, p2.id, "stopped");
  store.endProcess(org, p3.id, "stopped");
  store.endProcess(org, p4.id, "stopped");
});

test("enforces workspace bundle byte limit at the exact boundary", (t) => {
  const dir = mkdtempSync(join(homedir(), ".agos-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, "control.sqlite"), {
    limits: { workspaceBundleBytes: 100 },
  });
  t.after(() => store.close());

  const org = store.createOrg();
  const ws1 = store.createWorkspace(org, "Uno");
  const ws2 = store.createWorkspace(org, "Dos");
  const sixty = new Uint8Array(60).fill(1);
  const forty = new Uint8Array(40).fill(2);
  const one = new Uint8Array(1).fill(3);

  store.uploadBundle(org, "a.js", [{ path: "a.js", bytes: sixty }], ws1.id);
  // Exact boundary (60 + 40 = 100) succeeds.
  store.uploadBundle(org, "b.js", [{ path: "b.js", bytes: forty }], ws1.id);
  // Re-uploading an already-present blob adds 0 bytes and succeeds.
  store.uploadBundle(org, "a.js", [{ path: "a.js", bytes: sixty }], ws1.id);
  // 1 byte over (101) is refused.
  assert.throws(
    () => store.uploadBundle(org, "c.js", [{ path: "c.js", bytes: one }], ws1.id),
    /bundles del workspace/i,
  );
  const unassigned = store.uploadBundle(org, "c.js", [{ path: "c.js", bytes: one }]);
  assert.throws(() => store.createApp(org, "Grande", ws1.id, unassigned.id, "container"), /bundles del workspace/i);
  store.createApp(org, "Adjunto", ws2.id, unassigned.id, "container");
  // Another workspace has its own quota.
  store.uploadBundle(org, "c.js", [{ path: "c.js", bytes: sixty }], ws2.id);
  assert.throws(
    () => store.uploadBundle(org, "b.js", [{ path: "b.js", bytes: forty }], ws2.id),
    /bundles del workspace/i,
  );
});

test("refuses new bundles and new app data when free disk space is under the limit", async (t) => {
  const dir = mkdtempSync(join(homedir(), ".agos-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let freeFraction = 0.1;
  const store = new Store(join(dir, "control.sqlite"), {
    limits: { minFreeDiskFraction: 0.1 },
    freeDiskFraction: () => freeFraction,
  });
  t.after(() => store.close());

  const org = store.createOrg();
  const ws = store.createWorkspace(org, "Taller");
  // At exact boundary (0.10), bundle upload and kv.put succeed.
  const bundle = store.uploadBundle(org, file.path, [file], ws.id);
  const app = store.createApp(org, "Notas", ws.id, bundle.id, "container");
  const resource = store.createResource(org, ws.id, "kv");
  store.createGrant(org, app.id, resource.id, "NOTES", ["get", "put", "delete"]);
  const proc = store.startProcess(org, app.id).process;
  assert.deepEqual(await store.dispatch(org, proc.id, "NOTES", "put", ["k", "v"]), { status: "done", value: null });

  // Under the limit (0.099), new bundles and kv.put are refused, while kv.get and kv.delete still work.
  freeFraction = 0.099;
  assert.throws(
    () => store.uploadBundle(org, "other.js", [{ path: "other.js", bytes: Uint8Array.of(9) }], ws.id),
    /espacio libre/i,
  );
  assert.deepEqual(await store.dispatch(org, proc.id, "NOTES", "put", ["k2", "v2"]), {
    status: "error",
    code: "disk_full",
    message: "Espacio libre insuficiente en el volumen de datos.",
  });
  assert.deepEqual(await store.dispatch(org, proc.id, "NOTES", "get", ["k"]), { status: "done", value: "v" });
  assert.deepEqual(await store.dispatch(org, proc.id, "NOTES", "delete", ["k"]), { status: "done", value: true });
});
