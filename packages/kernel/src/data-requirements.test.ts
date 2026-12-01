import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import type { AppId, Identity } from "@ag-os/protocol";
import { StoreInputError } from "@ag-os/protocol";
import type { AppDrafts } from "./app-drafts.ts";
import { key, type PolicySnapshot, type Source } from "./chat-sources.ts";
import {
  applyGrowth,
  effectiveRequirements,
  mcpSource,
  type Recipient,
  type Requirement,
  recordRequirements,
  requirementGraph,
  requirementsOf,
  resourceRequirements,
  unverifiable,
  verifyRequirements,
} from "./data-requirements.ts";
import { migrate } from "./migrations.ts";
import { Store } from "./store.ts";

const BEFORE_REQUIREMENTS = 15;
const BEFORE_GRANT_INDEXES = 16;
const ref = "AGOS_MCP_CREDENTIAL_NORTH";
const orgId = "org-1";
const grant = { orgId, workspaceId: "ws-1", userId: "user-1" };
const north: Source = {
  id: "north",
  label: "Norte",
  endpoint: "https://north.example/mcp",
  method: "read_inventory",
  credentialEnv: ref,
  grants: [grant],
};
const recipient: Recipient = {
  user: { orgId: orgId as Identity["orgId"], id: "user-1" as Identity["id"] },
  workspaceIds: ["ws-1"],
};
const snapshot = (...sources: Source[]): PolicySnapshot => ({
  sources,
  credential: (source) => (source.credentialEnv === ref ? "secret" : undefined),
});
const requirement = (change: Partial<Requirement> = {}): Requirement => ({
  ...mcpSource({ sourceId: "north", sourceKey: key(north), credentialRef: ref, label: "Norte" }),
  ...change,
});

test("verifyRequirements passes only while every condition of every requirement holds", () => {
  const cases: [string, Requirement[], PolicySnapshot, Recipient, boolean][] = [
    ["control: every condition holds", [requirement()], snapshot(north), recipient, true],
    ["no requirements", [], snapshot(), recipient, true],
    [
      "a different credential reference",
      [requirement({ credentialRef: "AGOS_MCP_CREDENTIAL_OTHER" })],
      snapshot(north),
      recipient,
      false,
    ],
    ["a NULL credential reference", [requirement({ credentialRef: null })], snapshot(north), recipient, false],
    ["an unknown kind", [requirement({ kind: "oauth_source" })], snapshot(north), recipient, false],
    ["the unverifiable sentinel", [unverifiable()], snapshot(north), recipient, false],
    ["one failing requirement among passing ones", [requirement(), unverifiable()], snapshot(north), recipient, false],
    ["a different source id", [requirement({ sourceId: "south" })], snapshot(north), recipient, false],
    [
      "a changed endpoint, so another key",
      [requirement()],
      snapshot({ ...north, endpoint: "https://moved.example/mcp" }),
      recipient,
      false,
    ],
    ["a changed method, so another key", [requirement()], snapshot({ ...north, method: "other" }), recipient, false],
    [
      "a repointed credential variable",
      [requirement()],
      snapshot({ ...north, credentialEnv: "AGOS_MCP_CREDENTIAL_OTHER" }),
      recipient,
      false,
    ],
    ["a disabled source", [requirement()], snapshot({ ...north, disabled: true }), recipient, false],
    [
      "a source with no credential",
      [requirement()],
      { sources: [north], credential: () => undefined },
      recipient,
      false,
    ],
    ["a source that left the policy", [requirement()], snapshot(), recipient, false],
    [
      "no grant for the recipient",
      [requirement()],
      snapshot({ ...north, grants: [{ ...grant, userId: "user-2" }] }),
      recipient,
      false,
    ],
    [
      "a grant in another org",
      [requirement()],
      snapshot({ ...north, grants: [{ ...grant, orgId: "org-2" }] }),
      recipient,
      false,
    ],
    [
      "a grant for a workspace the recipient does not own",
      [requirement()],
      snapshot(north),
      { ...recipient, workspaceIds: ["ws-2"] },
      false,
    ],
  ];
  for (const [name, requirements, policy, who, expected] of cases) {
    assert.equal(verifyRequirements(who, requirements, policy), expected, name);
  }
});

type Fixture = ReturnType<typeof fixture>;

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(homedir(), ".agos-requirements-"));
  const file = join(dir, "control.sqlite");
  const store = new Store(file);
  const db = new DatabaseSync(file);
  t.after(async () => {
    db.close();
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const org = store.createOrg();
  const identity = (subject: string) => {
    const token = store.identity.signIn(
      org,
      "https://issuer.example",
      subject,
      `${subject}@example.test`,
      "member",
      Date.now() + 60_000,
    );
    const user = store.identity.authenticate(org, "https://issuer.example", "session", token);
    assert.ok(user);
    return user;
  };
  const owner = identity("owner");
  const workspace = store.createWorkspace(owner, "Inventario");
  const bundle = store.uploadBundle(owner, "main.js", [
    { path: "main.js", bytes: Buffer.from("export default class {}") },
  ]);
  return { file, store, db, org, owner, workspace, bundle };
}

const resolveWith =
  (rows: string[]): Parameters<AppDrafts["createFromSource"]>[3] =>
  (_user, _chatId, selection) => ({
    provenance: { ...selection, sourceId: "north", sourceKey: key(north), turnId: "turn" },
    rows,
  });

function read(
  { store, owner, workspace }: Fixture,
  change: Partial<Parameters<Store["chats"]["recordSource"]>[3]> = {},
) {
  const chat = store.chats.createChat(owner, { workspaceId: workspace.id });
  assert.ok(chat);
  const started = store.chats.beginTurn(owner, chat.id, "request", "Consulta", ["north"]);
  assert.equal(started.status, "started");
  const result = {
    sourceId: "north",
    sourceKey: key(north),
    credentialRef: ref,
    label: "Norte",
    excerpt: "18 cajas",
    rows: ["18 cajas", "4 sillas"],
    ...change,
  };
  const recorded = store.chats.recordSource(owner, chat.id, started.turn.id, result);
  return { chat, started, recorded, result };
}

function sourcedApp(f: Fixture, rows = ["18 cajas"]) {
  const { chat, started, recorded } = read(f);
  assert.ok(recorded);
  assert.ok(f.store.chats.finishTurn(f.owner.orgId, chat.id, started.turn.id, "completed", "Hay 18 cajas."));
  const draft = f.store.appDrafts.createFromSource(
    f.owner,
    chat.id,
    { resultId: recorded.id, rowIds: [0] },
    resolveWith(rows),
  );
  assert.ok(draft);
  const confirmed = f.store.appDrafts.confirm(f.owner, draft.id, resolveWith(rows));
  assert.ok(typeof confirmed === "object");
  return { chat, appId: confirmed.appId };
}

const resourceOf = (db: DatabaseSync, appId: string) =>
  db.prepare("SELECT resource_id AS id FROM capability_grant WHERE app_id = ? AND binding = 'ITEMS'").get(appId)
    ?.id as string;

test("a source read writes its requirement with the credential reference in the same transaction", (t) => {
  const f = fixture(t);
  const { chat, started, recorded } = read(f);
  assert.ok(recorded);
  assert.deepEqual(requirementsOf(f.db, f.org, { kind: "chat", id: chat.id }), [requirement()]);
  assert.equal(f.store.chats.getChatSummary(f.owner, chat.id)?.externallySourced, true);

  f.store.chats.finishTurn(f.owner.orgId, chat.id, started.turn.id, "completed", "listo");
  const again = f.store.chats.beginTurn(f.owner, chat.id, "second", "Otra vez", ["north"]);
  assert.equal(again.status, "started");
  assert.ok(
    f.store.chats.recordSource(f.owner, chat.id, again.turn.id, {
      sourceId: "north",
      sourceKey: key(north),
      credentialRef: ref,
      label: "Norte",
      excerpt: "otra lectura",
    }),
  );
  assert.equal(requirementsOf(f.db, f.org, { kind: "chat", id: chat.id }).length, 1, "the same source is one row");

  const second = f.store.chats.createChat(f.owner, { workspaceId: f.workspace.id });
  assert.ok(second);
  const secondTurn = f.store.chats.beginTurn(f.owner, second.id, "request", "Consulta", ["north"]);
  assert.equal(secondTurn.status, "started");
  const refused = () =>
    f.store.chats.recordSource(f.owner, second.id, secondTurn.turn.id, {
      sourceId: "north",
      sourceKey: key(north),
      credentialRef: "",
      label: "Norte",
      excerpt: "18 cajas",
    });
  assert.throws(refused, /CHECK constraint failed/);
  assert.equal(
    f.db.prepare("SELECT count(*) AS n FROM chat_source_result WHERE turn_id = ?").get(secondTurn.turn.id)?.n,
    0,
    "the result rolled back with its requirement",
  );

  f.store.chats.finishTurn(f.owner.orgId, chat.id, again.turn.id, "completed", "listo");
  assert.equal(f.store.chats.deleteChat(f.owner, chat.id), "deleted");
  assert.equal(
    requirementsOf(f.db, f.org, { kind: "chat", id: chat.id }).length,
    1,
    "deleting a chat removes no requirement",
  );
});

test("a sourced App and its seeded resource carry the chat's requirements, and a revoked grant leaves the effective set alone", (t) => {
  const f = fixture(t);
  const { chat, appId } = sourcedApp(f);
  const chatRows = requirementsOf(f.db, f.org, { kind: "chat", id: chat.id });
  assert.deepEqual(chatRows, [requirement()]);
  assert.deepEqual(requirementsOf(f.db, f.org, { kind: "app", id: appId }), chatRows);
  const resource = resourceOf(f.db, appId);
  assert.deepEqual(requirementsOf(f.db, f.org, { kind: "resource", id: resource }), chatRows);

  const holder = f.store.createApp(f.owner, "Otra", f.workspace.id, f.bundle.id, "container");
  assert.deepEqual(effectiveRequirements(f.db, f.org, holder.id), [], "control: an App with no grant has none");
  const granted = f.store.createGrant(f.owner, holder.id, resource, "SOURCE", ["get"]);
  assert.deepEqual(effectiveRequirements(f.db, f.org, holder.id), chatRows);

  const before = effectiveRequirements(f.db, f.org, appId);
  f.store.revokeGrant(f.owner, granted.id);
  assert.deepEqual(effectiveRequirements(f.db, f.org, holder.id), chatRows, "a revoked grant still counts");
  const items = f.db.prepare("SELECT id FROM capability_grant WHERE app_id = ? AND binding = 'ITEMS'").get(appId)
    ?.id as string;
  f.store.revokeGrant(f.owner, items);
  assert.deepEqual(effectiveRequirements(f.db, f.org, appId), before);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM data_requirement").get()?.n, 3, "revoking removes no row");
});

test("only a grant with a read method brings a resource's requirements into an App", (t) => {
  const f = fixture(t);
  const { appId } = sourcedApp(f);
  const resource = resourceOf(f.db, appId);
  const expected = effectiveRequirements(f.db, f.org, appId);
  const writer = f.store.createApp(f.owner, "Escritora", f.workspace.id, f.bundle.id, "container");
  f.store.createGrant(f.owner, writer.id, resource, "SINK", ["put"]);
  assert.deepEqual(effectiveRequirements(f.db, f.org, writer.id), [], "write methods alone read nothing");

  const sql = f.store.createResource(f.owner, f.workspace.id, "sqlite");
  f.db
    .prepare(
      `INSERT INTO data_requirement (org_id, subject_kind, subject_id, kind, source_id, source_key, credential_ref, label, recorded_at)
       VALUES (?, 'resource', ?, 'mcp_source', 'north', ?, ?, 'Norte', 0)`,
    )
    .run(f.org, sql.id, key(north), ref);
  const executor = f.store.createApp(f.owner, "Ejecutora", f.workspace.id, f.bundle.id, "container");
  f.store.createGrant(f.owner, executor.id, sql.id, "DB", ["exec"]);
  assert.deepEqual(effectiveRequirements(f.db, f.org, executor.id), []);
  const querier = f.store.createApp(f.owner, "Consultora", f.workspace.id, f.bundle.id, "container");
  f.store.createGrant(f.owner, querier.id, sql.id, "DB", ["query"]);
  assert.deepEqual(effectiveRequirements(f.db, f.org, querier.id), expected);
});

test("an App holding only kv.delete on a sourced resource inherits its requirements", (t) => {
  const f = fixture(t);
  const { appId } = sourcedApp(f);
  const resource = resourceOf(f.db, appId);
  const expected = effectiveRequirements(f.db, f.org, appId);
  assert.equal(expected.length, 1);
  const putter = plainApp(f, "Solo put");
  f.store.createGrant(f.owner, putter.id, resource, "SINK", ["put"]);
  assert.deepEqual(effectiveRequirements(f.db, f.org, putter.id), [], "control: put reveals nothing");
  const deleter = plainApp(f, "Solo delete");
  f.store.createGrant(f.owner, deleter.id, resource, "SINK", ["delete"]);
  assert.deepEqual(effectiveRequirements(f.db, f.org, deleter.id), expected);
});

test("a sqlite resource connects no Apps, and keeps its own rows for a reader", (t) => {
  const f = fixture(t);
  const { appId: sourced } = sourcedApp(f);
  const sql = f.store.createResource(f.owner, f.workspace.id, "sqlite");
  f.store.createGrant(f.owner, sourced, sql.id, "DB", ["exec"]);
  const clean = plainApp(f, "Limpia");
  f.store.createGrant(f.owner, clean.id, sql.id, "DB", ["query"]);
  assert.deepEqual(effectiveRequirements(f.db, f.org, clean.id), [], "separate databases share no data");
  assert.deepEqual(resourceRequirements(f.db, f.org, sql.id), []);

  const shared = kvResource(f);
  f.store.createGrant(f.owner, sourced, shared.id, "OUT", ["put"]);
  const reader = plainApp(f, "Lectora");
  f.store.createGrant(f.owner, reader.id, shared.id, "IN", ["get"]);
  assert.deepEqual(
    effectiveRequirements(f.db, f.org, reader.id),
    effectiveRequirements(f.db, f.org, sourced),
    "control: kv still propagates",
  );
});

function plainApp(f: Fixture, name: string) {
  return f.store.createApp(f.owner, name, f.workspace.id, f.bundle.id, "container");
}

const kvResource = (f: Fixture) => f.store.createResource(f.owner, f.workspace.id, "kv");

test("a resource a sourced App writes carries that App's requirements to the Apps that read it", (t) => {
  const f = fixture(t);
  const { appId: b } = sourcedApp(f);
  const own = requirementsOf(f.db, f.org, { kind: "app", id: b });
  assert.equal(own.length, 1);
  const shared = kvResource(f);
  f.store.createGrant(f.owner, b, shared.id, "OUT", ["put"]);
  assert.deepEqual(requirementsOf(f.db, f.org, { kind: "resource", id: shared.id }), [], "the resource has no rows");

  const reader = plainApp(f, "Lectora");
  assert.deepEqual(effectiveRequirements(f.db, f.org, reader.id), [], "control: no grant, no requirements");
  f.store.createGrant(f.owner, reader.id, shared.id, "IN", ["get"]);
  assert.deepEqual(effectiveRequirements(f.db, f.org, reader.id), own);
  assert.deepEqual(resourceRequirements(f.db, f.org, shared.id), own);

  const writerOnly = plainApp(f, "Solo escribe");
  f.store.createGrant(f.owner, writerOnly.id, shared.id, "OUT", ["put"]);
  assert.deepEqual(effectiveRequirements(f.db, f.org, writerOnly.id), [], "a write grant alone reads nothing");

  const publishReader = () =>
    f.store.appAccess.publish(f.org, new Map([["https://lectora.apps.localhost", reader.id]]));
  assert.throws(publishReader, StoreInputError, "the reader of laundered data cannot be shared");
});

test("requirements flow along a chain of write and read grants", (t) => {
  const f = fixture(t);
  const { appId: b } = sourcedApp(f);
  const own = requirementsOf(f.db, f.org, { kind: "app", id: b });
  const first = kvResource(f);
  const second = kvResource(f);
  const c = plainApp(f, "Puente");
  const d = plainApp(f, "Final");
  f.store.createGrant(f.owner, b, first.id, "OUT", ["put"]);
  f.store.createGrant(f.owner, c.id, first.id, "IN", ["get"]);
  f.store.createGrant(f.owner, c.id, second.id, "OUT", ["put"]);
  f.store.createGrant(f.owner, d.id, second.id, "IN", ["list"]);
  assert.deepEqual(effectiveRequirements(f.db, f.org, c.id), own);
  assert.deepEqual(effectiveRequirements(f.db, f.org, d.id), own);
  assert.deepEqual(resourceRequirements(f.db, f.org, second.id), own);
});

test("a cycle of write and read grants terminates and still carries the requirements", (t) => {
  const f = fixture(t);
  const { appId: b } = sourcedApp(f);
  const own = requirementsOf(f.db, f.org, { kind: "app", id: b });
  const first = kvResource(f);
  const second = kvResource(f);
  const c = plainApp(f, "Anillo");
  f.store.createGrant(f.owner, b, first.id, "OUT", ["put"]);
  f.store.createGrant(f.owner, c.id, first.id, "IN", ["get"]);
  f.store.createGrant(f.owner, c.id, second.id, "OUT", ["put"]);
  f.store.createGrant(f.owner, b, second.id, "IN", ["get"]);
  assert.deepEqual(effectiveRequirements(f.db, f.org, c.id), own);
  assert.deepEqual(effectiveRequirements(f.db, f.org, b), own, "deduplicated by identity");
  assert.deepEqual(resourceRequirements(f.db, f.org, first.id), own);
  assert.deepEqual(resourceRequirements(f.db, f.org, second.id), own);

  const selfLoop = plainApp(f, "Bucle");
  const loop = kvResource(f);
  f.store.createGrant(f.owner, selfLoop.id, loop.id, "OUT", ["put"]);
  f.store.createGrant(f.owner, selfLoop.id, loop.id, "IN", ["get"]);
  assert.deepEqual(effectiveRequirements(f.db, f.org, selfLoop.id), [], "control: a clean loop stays clean");
});

test("control: a clean writer does not make its readers sourced", (t) => {
  const f = fixture(t);
  const shared = kvResource(f);
  const writer = plainApp(f, "Limpia");
  const reader = plainApp(f, "Lectora");
  f.store.createGrant(f.owner, writer.id, shared.id, "OUT", ["put"]);
  f.store.createGrant(f.owner, reader.id, shared.id, "IN", ["get"]);
  assert.deepEqual(effectiveRequirements(f.db, f.org, reader.id), []);
  assert.deepEqual(resourceRequirements(f.db, f.org, shared.id), []);
  assert.doesNotThrow(() => f.store.appAccess.publish(f.org, new Map([["https://lectora.apps.localhost", reader.id]])));
});

test("a revoked write grant still carries the writer's requirements", (t) => {
  const f = fixture(t);
  const { appId: b } = sourcedApp(f);
  const own = requirementsOf(f.db, f.org, { kind: "app", id: b });
  const shared = kvResource(f);
  const reader = plainApp(f, "Lectora");
  const write = f.store.createGrant(f.owner, b, shared.id, "OUT", ["put"]);
  f.store.createGrant(f.owner, reader.id, shared.id, "IN", ["get"]);
  f.store.revokeGrant(f.owner, write.id);
  assert.deepEqual(effectiveRequirements(f.db, f.org, reader.id), own);
  assert.deepEqual(resourceRequirements(f.db, f.org, shared.id), own);
});

test("one graph answers every App and resource as a fresh query does, over chains, cycles, revoked grants, discloses, and sqlite", (t) => {
  const f = fixture(t);
  const { appId: b } = sourcedApp(f);
  const own = requirementsOf(f.db, f.org, { kind: "app", id: b });
  const first = kvResource(f);
  const second = kvResource(f);
  const chainEnd = plainApp(f, "Final");
  const ring = plainApp(f, "Anillo");
  f.store.createGrant(f.owner, b, first.id, "OUT", ["put"]);
  f.store.createGrant(f.owner, ring.id, first.id, "IN", ["get"]);
  f.store.createGrant(f.owner, ring.id, second.id, "OUT", ["put"]);
  f.store.createGrant(f.owner, b, second.id, "BACK", ["get"]);
  f.store.createGrant(f.owner, chainEnd.id, second.id, "IN", ["list"]);

  const revokedShared = kvResource(f);
  const revokedReader = plainApp(f, "Lectora revocada");
  const revokedWrite = f.store.createGrant(f.owner, b, revokedShared.id, "REVOKED", ["put"]);
  f.store.createGrant(f.owner, revokedReader.id, revokedShared.id, "IN", ["get"]);
  f.store.revokeGrant(f.owner, revokedWrite.id);

  const disclosed = kvResource(f);
  const deleter = plainApp(f, "Solo delete");
  f.store.createGrant(f.owner, b, disclosed.id, "DISCLOSED", ["put"]);
  f.store.createGrant(f.owner, deleter.id, disclosed.id, "SINK", ["delete"]);

  const sql = f.store.createResource(f.owner, f.workspace.id, "sqlite");
  const querier = plainApp(f, "Consultora");
  const executor = plainApp(f, "Ejecutora");
  f.store.createGrant(f.owner, b, sql.id, "DB", ["exec"]);
  f.store.createGrant(f.owner, querier.id, sql.id, "DB", ["query"]);
  f.store.createGrant(f.owner, executor.id, sql.id, "DB", ["exec"]);

  const clean = plainApp(f, "Limpia");
  const graph = requirementGraph(f.db, f.org);
  const apps = [b, chainEnd.id, ring.id, revokedReader.id, deleter.id, querier.id, executor.id, clean.id];
  for (const appId of apps) {
    assert.deepEqual(graph.effective(appId), effectiveRequirements(f.db, f.org, appId), appId);
  }
  for (const resource of [first.id, second.id, revokedShared.id, disclosed.id, sql.id, resourceOf(f.db, b)]) {
    assert.deepEqual(graph.resource(resource), resourceRequirements(f.db, f.org, resource), resource);
  }
  for (const reached of [b, chainEnd.id, ring.id, revokedReader.id, deleter.id]) {
    assert.deepEqual(graph.effective(reached), own, "control: the graph is not empty where requirements flow");
  }
  for (const quiet of [querier.id, executor.id, clean.id]) assert.deepEqual(graph.effective(quiet), []);
  assert.equal(graph.effective(b), graph.effective(b), "a repeated question reuses the answer");
});

test("a method the registry does not know counts as both a read and a write", (t) => {
  const f = fixture(t);
  const { appId: b } = sourcedApp(f);
  const own = requirementsOf(f.db, f.org, { kind: "app", id: b });
  const shared = kvResource(f);
  const reader = plainApp(f, "Lectora");
  const writer = f.store.createGrant(f.owner, b, shared.id, "OUT", ["put"]);
  const read = f.store.createGrant(f.owner, reader.id, shared.id, "IN", ["get"]);
  const retype = f.db.prepare("UPDATE capability_grant SET methods = ? WHERE id = ?");
  retype.run(JSON.stringify(["frobnicate"]), writer.id);
  retype.run(JSON.stringify(["get"]), read.id);
  assert.deepEqual(effectiveRequirements(f.db, f.org, reader.id), own, "an unknown writer method writes");
  retype.run(JSON.stringify(["put"]), writer.id);
  retype.run(JSON.stringify(["frobnicate"]), read.id);
  assert.deepEqual(effectiveRequirements(f.db, f.org, reader.id), own, "an unknown reader method reads");
  retype.run(JSON.stringify(["get"]), writer.id);
  assert.deepEqual(effectiveRequirements(f.db, f.org, reader.id), [], "control: a known read method does not write");
});

test("a sourced chat previews its source labels, and its App and an App that holds its resource stay private", (t) => {
  const f = fixture(t);
  const { store, owner, org, db } = f;
  const { chat, appId } = sourcedApp(f);
  const preview = store.chatShares.preview(owner, chat.id);
  assert.ok(preview.status === "ready");
  assert.deepEqual(preview.sources, ["Norte"]);
  assert.deepEqual(store.blueprints.preview(owner, appId), { status: "private" });
  assert.deepEqual(store.appDrafts.app(owner, appId), { id: appId, private: true });
  assert.deepEqual(store.appDrafts.apps(owner), [{ id: appId, name: "Lista de la fuente", private: true }]);
  assert.throws(
    () => store.appAccess.publish(org, new Map([["https://inventario.apps.localhost", appId]])),
    StoreInputError,
  );

  const holder = store.createApp(owner, "Otra", f.workspace.id, f.bundle.id, "container");
  store.createGrant(owner, holder.id, resourceOf(db, appId), "SOURCE", ["get"]);
  assert.throws(
    () => store.appAccess.publish(org, new Map([["https://otra.apps.localhost", holder.id]])),
    StoreInputError,
  );

  const open = store.createApp(owner, "Libre", f.workspace.id, f.bundle.id, "container");
  assert.doesNotThrow(() => store.appAccess.publish(org, new Map([["https://libre.apps.localhost", open.id]])));

  const plain = store.chats.createChat(owner, { workspaceId: f.workspace.id });
  assert.ok(plain);
  const turn = store.chats.beginTurn(owner, plain.id, "plain", "Hola");
  assert.equal(turn.status, "started");
  store.chats.finishTurn(org, plain.id, turn.turn.id, "completed", "Hola");
  assert.equal(store.chatShares.preview(owner, plain.id).status, "ready", "control: an unsourced chat previews");
  const draft = store.appDrafts.create(owner, plain.id, {
    version: 1,
    kind: "checklist",
    title: "Mudanza",
    items: ["cajas"],
  });
  assert.ok(draft);
  const created = store.appDrafts.confirm(owner, draft.draftId);
  assert.ok(typeof created === "object");
  assert.equal(store.blueprints.preview(owner, created.appId).status, "ready", "control: an unsourced App previews");
  assert.deepEqual(store.appDrafts.app(owner, created.appId), { id: created.appId, private: false });
});

test("a draft made before the chat read a source is refused after the read, and new drafts need the sourced chat", (t) => {
  const f = fixture(t);
  const { store, owner } = f;
  const chat = store.chats.createChat(owner, { workspaceId: f.workspace.id });
  assert.ok(chat);
  const draft = store.appDrafts.create(owner, chat.id, {
    version: 1,
    kind: "checklist",
    title: "Mudanza",
    items: ["cajas"],
  });
  assert.ok(draft);
  const started = store.chats.beginTurn(owner, chat.id, "request", "Consulta", ["north"]);
  assert.equal(started.status, "started");
  assert.ok(store.chats.recordSource(owner, chat.id, started.turn.id, read(f).result));
  assert.equal(store.appDrafts.confirm(owner, draft.draftId), "source_restricted");
  assert.equal(
    store.appDrafts.create(owner, chat.id, { version: 1, kind: "checklist", title: "Otra", items: ["sillas"] }),
    undefined,
  );
});

test("a sourced draft whose chat has no requirements still makes a sourced App", (t) => {
  const f = fixture(t);
  const again = sourcedAppWithoutLedger(f);
  assert.deepEqual(requirementsOf(f.db, f.org, { kind: "app", id: again }), [unverifiable()]);
  assert.deepEqual(effectiveRequirements(f.db, f.org, again), [unverifiable()]);
});

function sourcedAppWithoutLedger(f: Fixture): AppId {
  const { chat, started, recorded } = read(f);
  assert.ok(recorded);
  f.store.chats.finishTurn(f.owner.orgId, chat.id, started.turn.id, "completed", "ok");
  const draft = f.store.appDrafts.createFromSource(
    f.owner,
    chat.id,
    { resultId: recorded.id, rowIds: [0] },
    resolveWith(["a"]),
  );
  assert.ok(draft);
  f.db.prepare("DELETE FROM data_requirement WHERE subject_kind = 'chat' AND subject_id = ?").run(chat.id);
  const confirmed = f.store.appDrafts.confirm(f.owner, draft.id, resolveWith(["a"]));
  assert.ok(typeof confirmed === "object");
  return confirmed.appId;
}

test("upgrading backfills requirements and fails closed for flagged chats and seeded Apps", (t) => {
  const dir = mkdtempSync(join(homedir(), ".agos-requirements-upgrade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "control.sqlite");

  const legacy = new DatabaseSync(file);
  migrate(legacy, BEFORE_REQUIREMENTS);
  assert.equal(Number(legacy.prepare("PRAGMA user_version").get()?.user_version), BEFORE_REQUIREMENTS);
  const run = (sql: string, ...args: (string | number | null)[]) => legacy.prepare(sql).run(...args);
  const org = "org-1";
  run("INSERT INTO org (org_id) VALUES (?)", org);
  run(
    "INSERT INTO user (org_id, id, issuer, subject, email, role) VALUES (?, 'owner', 'iss', 'sub', 'o@example.test', 'member')",
    org,
  );
  run("INSERT INTO workspace (org_id, id, name, owner_id) VALUES (?, 'ws', 'Taller', 'owner')", org);
  run("INSERT INTO bundle (org_id, id, manifest, local_owner) VALUES (?, 'bundle', '{}', 0)", org);
  const chat = (id: string, flagged: number) =>
    run(
      "INSERT INTO chat (org_id, id, workspace_id, owner_id, title, created_at, updated_at, externally_sourced) VALUES (?, ?, 'ws', 'owner', ?, 1, 1, ?)",
      org,
      id,
      id,
      flagged,
    );
  let counter = 0;
  const result = (chatId: string, sourceId: string, label: string) => {
    counter++;
    const turn = `turn-${chatId}-${sourceId}`;
    run(
      "INSERT INTO chat_turn (org_id, chat_id, sequence, id, request_id, state, user_message, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'completed', 'q', 1, 1)",
      org,
      chatId,
      counter,
      turn,
      turn,
    );
    const id = `00000000-0000-4000-8000-${String(counter).padStart(12, "0")}`;
    run(
      "INSERT INTO chat_source_result (org_id, id, turn_id, source_id, source_key, label, excerpt, rows) VALUES (?, ?, ?, ?, 'key-1', ?, 'x', '[\"a\"]')",
      org,
      id,
      turn,
      sourceId,
      label,
    );
    return id;
  };
  const app = (id: string, seed: string | null, chatId: string, withResource = false) => {
    run(
      "INSERT INTO app (org_id, id, name, workspace_id, bundle_id, runtime) VALUES (?, ?, ?, 'ws', 'bundle', 'container')",
      org,
      id,
      id,
    );
    run(
      'INSERT INTO app_draft (org_id, id, workspace_id, owner_id, chat_id, spec, state, app_id, created_at, updated_at, source_seed) VALUES (?, ?, \'ws\', \'owner\', ?, \'{"version":1,"kind":"checklist","title":"T","items":[]}\', \'confirmed\', ?, 1, 1, ?)',
      org,
      `draft-${id}`,
      chatId,
      id,
      seed,
    );
    if (withResource) {
      run("INSERT INTO resource (org_id, id, workspace_id, type) VALUES (?, ?, 'ws', 'kv')", org, `res-${id}`);
      run(
        "INSERT INTO capability_grant (org_id, id, app_id, resource_id, binding, methods, revoked_at, approval) VALUES (?, ?, ?, ?, 'ITEMS', '[\"get\",\"put\"]', NULL, 'auto')",
        org,
        `grant-${id}`,
        id,
        `res-${id}`,
      );
    }
  };
  const seed = (resultId: string) =>
    JSON.stringify({ resultId, rowIds: [0], sourceId: "north", sourceKey: "key-1", turnId: "t" });

  chat("flagged-with-results", 1);
  result("flagged-with-results", "north", "Norte");
  result("flagged-with-results", "south", "Sur");
  chat("flagged-empty", 1);
  chat("clean", 0);
  chat("seeded", 1);
  const seeded = result("seeded", "north", "Norte");
  app("app-seeded", seed(seeded), "seeded", true);
  app("app-lost-chat", seed("00000000-0000-4000-8000-000000000999"), "deleted-chat");
  chat("bad-seed", 1);
  result("bad-seed", "north", "Norte");
  app("app-bad-seed", "{}", "bad-seed");
  app("app-empty-ledger-seed", JSON.stringify([]), "deleted-chat-2");
  app("app-plain", null, "flagged-with-results");
  legacy.close();

  const store = new Store(file);
  t.after(() => store.close());
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  const subject = (kind: "chat" | "app" | "resource", id: string) => requirementsOf(db, org, { kind, id });
  const labels = (rows: Requirement[]) =>
    rows.map(({ kind, sourceId, credentialRef, label }) => `${kind}:${sourceId}:${credentialRef}:${label}`);

  assert.deepEqual(labels(subject("chat", "flagged-with-results")), [
    "mcp_source:north:null:Norte",
    "mcp_source:south:null:Sur",
  ]);
  assert.deepEqual(subject("chat", "flagged-empty"), [unverifiable()], "a flag with no result row gets the sentinel");
  assert.deepEqual(subject("chat", "clean"), []);
  assert.deepEqual(labels(subject("app", "app-seeded")), ["mcp_source:north:null:Norte"]);
  assert.deepEqual(labels(subject("resource", "res-app-seeded")), ["mcp_source:north:null:Norte"]);
  assert.deepEqual(
    labels(subject("app", "app-lost-chat")),
    ["mcp_source:north:null:Fuente no disponible"],
    "chat deletion does not unsource the App",
  );
  assert.deepEqual(labels(subject("app", "app-bad-seed")), [
    "mcp_source:north:null:Norte",
    "unverifiable::null:Fuente no verificable",
  ]);
  assert.deepEqual(subject("app", "app-empty-ledger-seed"), [unverifiable()]);
  assert.deepEqual(subject("app", "app-plain"), [], "an App from a non-seed draft was never sourced");

  const owner = { id: "owner", orgId: org } as Identity;
  const columns = db
    .prepare("PRAGMA table_info(chat)")
    .all()
    .map(({ name }) => name);
  assert.ok(!columns.includes("externally_sourced"));
  assert.ok(
    !db
      .prepare("PRAGMA table_info(shell_app_spec)")
      .all()
      .some(({ name }) => name === "sourced"),
  );
  const flagged = store.chatShares.preview(owner, "flagged-with-results");
  assert.ok(flagged.status === "ready");
  assert.deepEqual(flagged.sources, ["Norte", "Sur"]);
  assert.ok(
    flagged.requirements.every(({ credentialRef }) => credentialRef === null),
    "a backfilled chat names no credential, so no recipient passes it",
  );
  for (const id of ["app-seeded", "app-lost-chat", "app-bad-seed", "app-empty-ledger-seed"] as AppId[]) {
    assert.deepEqual(store.blueprints.preview(owner, id), { status: "private" }, id);
    assert.equal(store.appDrafts.app(owner, id)?.private, true, id);
    assert.throws(
      () => store.appAccess.publish(org as never, new Map([[`https://${id}.apps.localhost`, id]])),
      StoreInputError,
      id,
    );
    const grants = {
      sources: [
        {
          id: "north",
          label: "Norte",
          endpoint: "https://north.example/mcp",
          method: "m",
          credentialEnv: ref,
          grants: [{ orgId: org, workspaceId: "ws", userId: "owner" }],
        },
      ],
      credential: () => "secret",
    };
    const everyone = { user: owner, workspaceIds: ["ws"] };
    assert.equal(
      verifyRequirements(everyone, effectiveRequirements(db, org, id), grants),
      false,
      `${id} stays unshareable`,
    );
  }
  assert.equal(
    store.blueprints.preview(owner, "app-plain" as AppId).status,
    "ready",
    "control: the non-seed App still previews",
  );
});

function legacyDatabase(t: TestContext): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  migrate(db, BEFORE_REQUIREMENTS);
  db.exec(`
    INSERT INTO org (org_id) VALUES ('org');
    INSERT INTO user (org_id, id, issuer, subject, email, role) VALUES ('org', 'owner', 'iss', 'sub', 'o@example.test', 'member');
    INSERT INTO workspace (org_id, id, name, owner_id) VALUES ('org', 'ws', 'Taller', 'owner');
    INSERT INTO bundle (org_id, id, manifest, local_owner) VALUES ('org', 'bundle', '{}', 0);
  `);
  return db;
}

test("upgrading marks only the original seeded ITEMS resource, not one bound after the grant was revoked", (t) => {
  const db = legacyDatabase(t);
  db.exec(`
    INSERT INTO app (org_id, id, name, workspace_id, bundle_id, runtime) VALUES
      ('org', 'seeded', 'Seeded', 'ws', 'bundle', 'container'),
      ('org', 'clean', 'Clean', 'ws', 'bundle', 'container');
    INSERT INTO app_draft (org_id, id, workspace_id, owner_id, chat_id, spec, state, app_id, created_at, updated_at, source_seed) VALUES
      ('org', 'derived', 'ws', 'owner', 'gone', '{}', 'confirmed', 'seeded', 1, 1, '{"sourceId":"source","sourceKey":"key"}'),
      ('org', 'plain', 'ws', 'owner', 'gone-plain', '{"version":1,"kind":"checklist","title":"Clean"}', 'confirmed', 'clean', 1, 1, NULL);
    INSERT INTO resource (org_id, id, workspace_id, type) VALUES ('org', 'original', 'ws', 'kv'), ('org', 'replacement', 'ws', 'kv');
    INSERT INTO capability_grant (org_id, id, app_id, resource_id, binding, methods, revoked_at, approval) VALUES
      ('org', 'original-grant', 'seeded', 'original', 'ITEMS', '["get","put"]', '2026-11-28', 'auto'),
      ('org', 'replacement-grant', 'seeded', 'replacement', 'ITEMS', '["get"]', NULL, 'auto');
  `);
  migrate(db);
  const subjects = (kind: string) =>
    db
      .prepare("SELECT DISTINCT subject_id FROM data_requirement WHERE subject_kind = ? ORDER BY subject_id")
      .all(kind)
      .map(({ subject_id }) => subject_id);
  assert.deepEqual(subjects("resource"), ["original"], "the resource bound after the revocation stays clean");
  assert.deepEqual(subjects("app"), ["seeded"], "control: the seeded App still carries its requirement");
});

test("upgrading gives a flagged chat whose only result has an empty source the unverifiable sentinel", (t) => {
  const db = legacyDatabase(t);
  db.exec(`
    INSERT INTO chat (org_id, id, workspace_id, owner_id, title, created_at, updated_at, externally_sourced) VALUES
      ('org', 'incomplete', 'ws', 'owner', 'Incomplete', 1, 1, 1),
      ('org', 'complete', 'ws', 'owner', 'Complete', 1, 1, 1);
    INSERT INTO chat_turn (org_id, chat_id, sequence, id, request_id, state, user_message, created_at, updated_at) VALUES
      ('org', 'incomplete', 1, 'turn-a', 'req-a', 'completed', 'q', 1, 1),
      ('org', 'complete', 1, 'turn-b', 'req-b', 'completed', 'q', 1, 1);
    INSERT INTO chat_source_result (org_id, id, turn_id, source_id, source_key, label, excerpt) VALUES
      ('org', 'r-a', 'turn-a', '', '', 'Vacia', 'x'),
      ('org', 'r-b', 'turn-b', 'north', 'key-1', 'Norte', 'x');
  `);
  migrate(db);
  assert.deepEqual(requirementsOf(db, "org", { kind: "chat", id: "incomplete" }), [unverifiable()]);
  assert.deepEqual(
    requirementsOf(db, "org", { kind: "chat", id: "complete" }).map(({ kind, sourceId }) => `${kind}:${sourceId}`),
    ["mcp_source:north"],
    "control: a complete result still records its source",
  );
});

test("upgrading adds the grant lookup indexes without touching existing grants", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  migrate(db, BEFORE_GRANT_INDEXES);
  db.exec(`
    INSERT INTO org (org_id) VALUES ('org');
    INSERT INTO user (org_id, id, issuer, subject, email, role) VALUES ('org', 'owner', 'iss', 'sub', 'o@example.test', 'member');
    INSERT INTO workspace (org_id, id, name, owner_id) VALUES ('org', 'ws', 'Taller', 'owner');
    INSERT INTO bundle (org_id, id, manifest, local_owner) VALUES ('org', 'bundle', '{}', 0);
    INSERT INTO app (org_id, id, name, workspace_id, bundle_id, runtime) VALUES ('org', 'app', 'App', 'ws', 'bundle', 'container');
    INSERT INTO resource (org_id, id, workspace_id, type) VALUES ('org', 'res', 'ws', 'kv');
    INSERT INTO capability_grant (org_id, id, app_id, resource_id, binding, methods, revoked_at, approval) VALUES
      ('org', 'live', 'app', 'res', 'NOTES', '["get"]', NULL, 'auto'),
      ('org', 'old', 'app', 'res', 'NOTES', '["get","put"]', '2026-11-28', 'auto');
  `);
  const indexes = () =>
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'capability_grant' ORDER BY name")
      .all()
      .map(({ name }) => name as string);
  assert.ok(!indexes().includes("capability_grant_by_app"), "control: the old database has no such index");
  migrate(db);
  assert.ok(indexes().includes("capability_grant_by_app"));
  assert.ok(indexes().includes("capability_grant_by_resource"));
  assert.equal(Number(db.prepare("SELECT count(*) AS n FROM capability_grant").get()?.n), 2);
  const plan = (column: string) =>
    db
      .prepare(`EXPLAIN QUERY PLAN SELECT methods FROM capability_grant WHERE org_id = ? AND ${column} = ?`)
      .all("org", "x")
      .map(({ detail }) => detail as string)
      .join(" ");
  assert.match(plan("app_id"), /capability_grant_by_app \(org_id=\? AND app_id=\?\)/);
  assert.match(plan("resource_id"), /capability_grant_by_resource \(org_id=\? AND resource_id=\?\)/);
});

const versionOf = (db: DatabaseSync, appId: string) =>
  db.prepare("SELECT requirement_version AS version FROM app WHERE id = ?").get(appId)?.version as number;

const flowRow = (db: DatabaseSync, orgId: string, workspaceId: string, id: string) => {
  db.prepare(
    `INSERT INTO flow (org_id, id, workspace_id, name, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, 0, 1, 1)`,
  ).run(orgId, id, workspaceId, id);
};

test("one growth helper bumps an App only when a grant, a seed, a flow link, or a sourced flow grows its requirements", (t) => {
  const f = fixture(t);
  const { appId: writer } = sourcedApp(f);
  const own = requirementsOf(f.db, f.org, { kind: "app", id: writer });
  const shared = kvResource(f);
  const reader = plainApp(f, "Lectora");
  f.store.createGrant(f.owner, reader.id, shared.id, "IN", ["get"]);
  assert.equal(versionOf(f.db, reader.id), 0, "control: a read of a clean resource does not grow");
  const rowsBefore = requirementsOf(f.db, f.org, { kind: "app", id: reader.id }).length;

  f.store.createGrant(f.owner, writer, shared.id, "OUT", ["put"]);
  assert.deepEqual(effectiveRequirements(f.db, f.org, reader.id), own);
  assert.equal(versionOf(f.db, reader.id), 1);
  assert.equal(
    requirementsOf(f.db, f.org, { kind: "app", id: reader.id }).length,
    rowsBefore,
    "no requirement rows are copied",
  );

  const seeded = plainApp(f, "Semilla");
  const box = kvResource(f);
  f.store.createGrant(f.owner, seeded.id, box.id, "IN", ["get"]);
  assert.equal(versionOf(f.db, seeded.id), 0);
  applyGrowth(f.db, f.org, { kind: "seed", resourceId: box.id }, () => {
    recordRequirements(f.db, f.org, { kind: "resource", id: box.id }, own);
  });
  assert.deepEqual(effectiveRequirements(f.db, f.org, seeded.id), own);
  assert.equal(versionOf(f.db, seeded.id), 1);

  const downstream = plainApp(f, "Abajo");
  flowRow(f.db, f.org, f.workspace.id, "flow");
  applyGrowth(f.db, f.org, { kind: "flow-link", upstreamAppId: writer, downstreamAppId: downstream.id }, () => {
    f.db
      .prepare(
        `INSERT INTO flow_link (org_id, upstream_app_id, downstream_app_id, flow_id, version, recorded_at)
         VALUES (?, ?, ?, 'flow', 1, 1)`,
      )
      .run(f.org, writer, downstream.id);
  });
  assert.deepEqual(effectiveRequirements(f.db, f.org, downstream.id), own);
  assert.equal(versionOf(f.db, downstream.id), 1);
  assert.deepEqual(effectiveRequirements(f.db, f.org, writer), own, "control: no link runs back to the upstream App");

  const sourced = plainApp(f, "Encendida");
  flowRow(f.db, f.org, f.workspace.id, "sourced");
  applyGrowth(f.db, f.org, { kind: "sourced-flow", appIds: [sourced.id] }, () => {
    f.db
      .prepare(
        `INSERT INTO flow_link (org_id, upstream_app_id, downstream_app_id, flow_id, version, recorded_at)
         VALUES (?, ?, ?, 'sourced', 1, 1)`,
      )
      .run(f.org, writer, sourced.id);
  });
  assert.deepEqual(effectiveRequirements(f.db, f.org, sourced.id), own);
  assert.equal(versionOf(f.db, sourced.id), 1);
});

test("growth ends the App session and a cycle of grants and links finishes", (t) => {
  const f = fixture(t);
  const { appId: left } = sourcedApp(f);
  const right = plainApp(f, "Derecha");
  const out = kvResource(f);
  const back = kvResource(f);
  f.store.createGrant(f.owner, left, out.id, "OUT", ["put"]);
  f.store.createGrant(f.owner, right.id, out.id, "IN", ["get"]);
  f.store.createGrant(f.owner, right.id, back.id, "OUT", ["put"]);
  f.store.createGrant(f.owner, left, back.id, "IN", ["get"]);
  flowRow(f.db, f.org, f.workspace.id, "ring");
  f.db
    .prepare(
      `INSERT INTO flow_link (org_id, upstream_app_id, downstream_app_id, flow_id, version, recorded_at) VALUES
       (?, ?, ?, 'ring', 1, 1), (?, ?, ?, 'ring', 1, 1)`,
    )
    .run(f.org, left, right.id, f.org, right.id, left);
  f.db
    .prepare(
      "INSERT INTO app_publication (org_id, id, origin, app_id, active) VALUES (?, 'pub', 'https://derecha.apps.localhost', ?, 1)",
    )
    .run(f.org, right.id);
  f.db
    .prepare(
      "INSERT INTO app_session (org_id, hash, publication_id, user_id, expires, provider, version) VALUES (?, 'hash', 'pub', ?, ?, NULL, 0)",
    )
    .run(f.org, f.owner.id, Date.now() + 60_000);
  const extra = mcpSource({ sourceId: "extra", sourceKey: "extra-key", credentialRef: ref, label: "Extra" });
  const bumped = applyGrowth(f.db, f.org, { kind: "seed", resourceId: out.id }, () => {
    recordRequirements(f.db, f.org, { kind: "resource", id: out.id }, [extra]);
  });
  assert.ok(bumped.includes(right.id));
  assert.equal(
    f.db.prepare("SELECT count(*) AS n FROM app_session WHERE publication_id = 'pub'").get()?.n,
    0,
    "the grown App's session ended",
  );
  assert.ok(versionOf(f.db, right.id) >= 1);
});
