import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { MAX_BUNDLE_BYTES, MAX_FILE_BYTES } from "../../protocol/src/bundle.ts";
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
