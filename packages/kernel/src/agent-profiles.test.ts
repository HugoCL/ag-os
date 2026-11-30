import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { type AgentProfile, agentProfiles } from "@ag-os/agent";
import { createChatSources, sourcePolicy } from "./chat-sources.ts";
import { migrations } from "./migrations.ts";
import { agentListing, chatAgent } from "./shell-http.ts";
import { Store } from "./store.ts";

const inventario: AgentProfile = {
  id: "inventario",
  version: 1,
  name: "Inventario",
  summary: "Responde sobre el inventario de la bodega.",
  instructions: "Cita la fuente de cada dato.",
  tools: ["readApprovedSources"],
  sources: ["north", "south", "denied", "guess"],
  starters: ["¿Cuántas cajas quedan?"],
  appStarters: [],
};

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(homedir(), ".agos-profiles-test-"));
  const path = join(dir, "control.sqlite");
  const store = new Store(path, { agentProfiles: [...agentProfiles({}), inventario] });
  t.after(async () => {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const org = store.createOrg();
  const user = (subject: string) => {
    const token = store.identity.signIn(
      org,
      "https://issuer.example",
      subject,
      `${subject}@example.test`,
      "member",
      Date.now() + 60_000,
    );
    const identity = store.identity.authenticate(org, "https://issuer.example", "session", token);
    assert.ok(identity);
    return identity;
  };
  return { dir, path, store, org, user };
}

test("the listing projects source hints for the caller and never names a hint the caller does not hold", (t) => {
  const { dir, store, org, user } = fixture(t);
  const owner = user("owner");
  const neighbor = user("neighbor");
  const workspace = store.createWorkspace(owner, "Bodega");
  const grants = [{ orgId: org, workspaceId: workspace.id, userId: owner.id }];
  const source = {
    endpoint: "https://north.example/mcp",
    method: "read_inventory",
    credentialEnv: "AGOS_MCP_CREDENTIAL_TEST",
    grants,
  };
  const policyFile = join(dir, "sources.json");
  writeFileSync(
    policyFile,
    JSON.stringify([
      { ...source, id: "north", label: "Norte" },
      { ...source, id: "south", label: "Sur", disabled: true },
      { ...source, id: "denied", label: "Privada", grants: [] },
    ]),
  );
  const sources = createChatSources(
    store.chats,
    sourcePolicy({ AGOS_MCP_POLICY_FILE: policyFile, AGOS_MCP_CREDENTIAL_TEST: "fixture-secret" }),
  );
  const card = (caller: typeof owner) =>
    agentListing(store.agentProfiles(org), sources.list(caller, workspace.id)).find(({ id }) => id === "inventario");

  assert.deepEqual(card(owner), {
    id: "inventario",
    name: "Inventario",
    summary: "Responde sobre el inventario de la bodega.",
    isDefault: false,
    sources: [{ label: "Norte", available: true }],
    unavailableSources: 3,
  });
  const hidden = card(neighbor);
  assert.deepEqual(hidden?.sources, []);
  assert.equal(hidden?.unavailableSources, 4);
  const serialized = JSON.stringify(agentListing(store.agentProfiles(org), sources.list(neighbor, workspace.id)));
  for (const secret of ["north", "south", "denied", "guess", "Norte", "Sur", "Privada", "Cita la fuente"]) {
    assert.equal(serialized.includes(secret), false, secret);
  }
  assert.deepEqual(
    agentListing(store.agentProfiles(org), []).map(({ id, isDefault }) => [id, isDefault]),
    [
      ["asistente", true],
      ["fuentes", false],
      ["listas", false],
      ["inventario", false],
    ],
  );
});

test("an org admin turns a profile off and on, each change is audited, and other orgs keep it", (t) => {
  const { store, org } = fixture(t);
  const other = store.createOrg();
  const ids = (scope: typeof org) => store.agentProfiles(scope).map(({ id }) => id);
  assert.ok(ids(org).includes("listas"));
  assert.deepEqual(store.setAgentProfile(org, "listas", false), { id: "listas", enabled: false });
  assert.deepEqual(ids(org), ["asistente", "fuentes", "inventario"]);
  assert.deepEqual(ids(other), ["asistente", "fuentes", "listas", "inventario"]);
  store.setAgentProfile(org, "listas", true);
  assert.deepEqual(ids(org), ["asistente", "fuentes", "listas", "inventario"]);
  assert.deepEqual(
    store.listAudit(org, { kind: "admin.agent_profile" }).map(({ detail }) => detail),
    [
      { id: "listas", enabled: false },
      { id: "listas", enabled: true },
    ],
  );
  for (const [id, enabled] of [
    ["desconocido", false],
    ["listas", "off"],
    [42, false],
  ] as const) {
    assert.throws(() => store.setAgentProfile(org, id, enabled), /Agente o estado no válido/);
  }
});

test("a failed audit insert rolls back turning a profile off", (t) => {
  const { store, org, path } = fixture(t);
  using db = new DatabaseSync(path);
  db.exec(`CREATE TRIGGER fail_agent_audit BEFORE INSERT ON audit_event
    WHEN NEW.kind = 'admin.agent_profile' BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`);
  assert.throws(() => store.setAgentProfile(org, "listas", false), /audit unavailable/);
  assert.ok(store.agentProfiles(org).some(({ id }) => id === "listas"));
});

test("the default profile cannot be turned off, and the refusal writes no policy row and no audit event", (t) => {
  const { store, org, path } = fixture(t);
  using db = new DatabaseSync(path);
  const rows = () => ({
    policy: db
      .prepare("SELECT key FROM org_policy WHERE org_id = ? AND key LIKE 'agent:%'")
      .all(org)
      .map(({ key }) => key),
    audit: store.listAudit(org, { kind: "admin.agent_profile" }),
  });
  assert.throws(
    () => store.setAgentProfile(org, "asistente", false),
    /El agente predeterminado no se puede desactivar\./,
  );
  assert.deepEqual(rows(), { policy: [], audit: [] });
  assert.ok(store.agentProfiles(org).some(({ id }) => id === "asistente"));
  store.setAgentProfile(org, "listas", false);
  assert.deepEqual(rows().policy, ["agent:listas"]);
});

test("a stored row that turns off the default profile still lists it", (t) => {
  const { store, org, path } = fixture(t);
  using db = new DatabaseSync(path);
  db.prepare("INSERT INTO org_policy (org_id, key, value) VALUES (?, 'agent:asistente', 0)").run(org);
  db.prepare("INSERT INTO org_policy (org_id, key, value) VALUES (?, 'agent:listas', 0)").run(org);
  const ids = store.agentProfiles(org).map(({ id }) => id);
  assert.ok(ids.includes("asistente"));
  assert.ok(!ids.includes("listas"));
});

function reopen(t: TestContext, path: string, profiles: AgentProfile[]) {
  const store = new Store(path, { agentProfiles: profiles });
  t.after(() => store.close());
  return store;
}

const pinned = ({ id, version, name, instructions, tools, sources, starters }: AgentProfile) => ({
  id,
  version,
  name,
  instructions,
  tools,
  sources,
  starters,
});

test("a chat pins a bounded copy of its profile, and a later operator edit or removal does not change it", (t) => {
  const { path, store, org, user } = fixture(t);
  const owner = user("owner");
  const chat = store.chats.createChat(owner, { agentProfile: inventario });
  const plain = store.chats.createChat(owner, {});
  assert.ok(chat && plain);
  using db = new DatabaseSync(path);
  const stored = db.prepare("SELECT agent_profile AS profile FROM chat WHERE id = ?").get(chat.id)?.profile;
  assert.deepEqual(JSON.parse(String(stored)), pinned(inventario), "no summary and no app starters");
  assert.throws(
    () => db.prepare("UPDATE chat SET agent_profile = ? WHERE id = ?").run(JSON.stringify("x".repeat(16_385)), chat.id),
    /CHECK constraint failed/,
  );

  const edited = { ...inventario, version: 2, instructions: "No cites nada.", tools: ["displayUi" as const] };
  const later = reopen(t, path, [...agentProfiles({}), edited]);
  const off = (id: string) => later.isAgentProfileOff(org, id);
  assert.deepEqual(later.chats.pinnedProfile(owner, chat.id), pinned(inventario));
  const turn = later.chats.beginTurn(owner, chat.id, "r1", "Hola", [], true, off);
  assert.ok(turn.status === "started");
  assert.deepEqual(turn.profile, pinned(inventario));
  const unpinned = later.chats.beginTurn(owner, plain.id, "r1", "Hola", [], true, off);
  assert.ok(unpinned.status === "started");
  assert.equal(unpinned.profile, undefined);

  const removed = reopen(t, path, agentProfiles({}));
  assert.ok(removed.chats.finishTurn(org, chat.id, turn.turn.id, "completed", "Sí."));
  const again = removed.chats.beginTurn(owner, chat.id, "r2", "Otra", [], true, (id) =>
    removed.isAgentProfileOff(org, id),
  );
  assert.equal(again.status, "started", "a removed file is not a turned-off profile");
});

test("turning a profile off blocks new turns in its chats and keeps their history readable", (t) => {
  const { store, org, user } = fixture(t);
  const owner = user("owner");
  const off = (id: string) => store.isAgentProfileOff(org, id);
  const listas = store.agentProfiles(org).find(({ id }) => id === "listas");
  const chat = store.chats.createChat(owner, { agentProfile: listas });
  const plain = store.chats.createChat(owner, {});
  assert.ok(chat && plain);
  const first = store.chats.beginTurn(owner, chat.id, "r1", "Organiza una mudanza", [], true, off);
  assert.ok(first.status === "started");
  store.chats.finishTurn(org, chat.id, first.turn.id, "completed", "Paso 1.");

  store.setAgentProfile(org, "listas", false);
  assert.deepEqual(store.chats.beginTurn(owner, chat.id, "r2", "Sigue", [], true, off), { status: "agent_disabled" });
  assert.equal(store.chats.beginTurn(owner, chat.id, "r1", "Organiza una mudanza", [], true, off).status, "duplicate");
  assert.deepEqual(
    store.chats
      .getChat(owner, chat.id)
      ?.turns.map(({ userMessage, assistantMessage }) => [userMessage, assistantMessage]),
    [["Organiza una mudanza", "Paso 1."]],
  );
  assert.equal(store.chats.beginTurn(owner, plain.id, "r1", "Hola", [], true, off).status, "started", "control");
  assert.equal(store.chats.beginTurn(owner, chat.id, "r3", "Sigue").status, "agent_disabled", "fails closed");
  store.setAgentProfile(org, "listas", true);
  assert.equal(store.chats.beginTurn(owner, chat.id, "r2", "Sigue", [], true, off).status, "started");
});

test("an admin turns off and back on a removed profile that a chat in the org still pins", (t) => {
  const { path, store, org, user } = fixture(t);
  const owner = user("owner");
  const other = store.createOrg();
  const chat = store.chats.createChat(owner, { agentProfile: inventario });
  assert.ok(chat);
  const first = store.chats.beginTurn(owner, chat.id, "r1", "Hola", [], true, (id) => store.isAgentProfileOff(org, id));
  assert.ok(first.status === "started");
  store.chats.finishTurn(org, chat.id, first.turn.id, "completed", "Quedan 18.");

  const removed = reopen(t, path, agentProfiles({}));
  const off = (id: string) => removed.isAgentProfileOff(org, id);
  assert.deepEqual(removed.setAgentProfile(org, "inventario", false), { id: "inventario", enabled: false });
  assert.deepEqual(removed.chats.beginTurn(owner, chat.id, "r2", "Sigue", [], true, off), {
    status: "agent_disabled",
  });
  assert.deepEqual(
    removed.chats.getChat(owner, chat.id)?.turns.map(({ assistantMessage }) => assistantMessage),
    ["Quedan 18."],
  );
  assert.deepEqual(removed.setAgentProfile(org, "inventario", true), { id: "inventario", enabled: true });
  assert.equal(removed.chats.beginTurn(owner, chat.id, "r2", "Sigue", [], true, off).status, "started");
  assert.equal(
    removed.agentProfiles(org).some(({ id }) => id === "inventario"),
    false,
    "still unavailable for new chats",
  );
  assert.deepEqual(
    removed.listAudit(org, { kind: "admin.agent_profile" }).map(({ detail }) => detail),
    [
      { id: "inventario", enabled: false },
      { id: "inventario", enabled: true },
    ],
  );
  assert.throws(() => removed.setAgentProfile(other, "inventario", false), /Agente o estado no válido/, "other org");
  assert.throws(() => removed.setAgentProfile(org, "desconocido", false), /Agente o estado no válido/, "unpinned");
  assert.throws(() => removed.setAgentProfile(org, "asistente", false), /no se puede desactivar/);
  assert.deepEqual(removed.listAudit(other, { kind: "admin.agent_profile" }), []);
});

test("a pinned profile that no longer parses keeps history readable and refuses new turns", (t) => {
  const { path, store, org, user } = fixture(t);
  const owner = user("owner");
  const off = (id: string) => store.isAgentProfileOff(org, id);
  const chat = store.chats.createChat(owner, { agentProfile: inventario });
  const plain = store.chats.createChat(owner, {});
  assert.ok(chat && plain);
  const first = store.chats.beginTurn(owner, chat.id, "r1", "Hola", [], true, off);
  assert.ok(first.status === "started");
  store.chats.finishTurn(org, chat.id, first.turn.id, "completed", "Quedan 18.");
  using db = new DatabaseSync(path);
  db.prepare("UPDATE chat SET agent_profile = '{}' WHERE id = ?").run(chat.id);

  assert.equal(store.chats.pinnedProfile(owner, chat.id), "invalid");
  assert.equal(store.chats.pinnedProfile(owner, plain.id), undefined);
  assert.equal(store.chats.getChat(owner, chat.id)?.turns.length, 1);
  assert.deepEqual(store.chats.beginTurn(owner, chat.id, "r2", "Sigue", [], true, off), { status: "agent_disabled" });
  assert.equal(store.chats.beginTurn(owner, plain.id, "r1", "Hola", [], true, off).status, "started", "control");
});

test("the chat agent preselects at most two hints that the person holds in the chat's workspace", (t) => {
  const { dir, store, org, user } = fixture(t);
  const owner = user("owner");
  const bodega = store.createWorkspace(owner, "Bodega");
  const taller = store.createWorkspace(owner, "Taller");
  const source = {
    endpoint: "https://north.example/mcp",
    method: "read_inventory",
    credentialEnv: "AGOS_MCP_CREDENTIAL_TEST",
    grants: [{ orgId: org, workspaceId: bodega.id, userId: owner.id }],
  };
  const policyFile = join(dir, "sources.json");
  writeFileSync(
    policyFile,
    JSON.stringify([
      { ...source, id: "north", label: "Norte" },
      { ...source, id: "south", label: "Sur" },
      { ...source, id: "east", label: "Este" },
      { ...source, id: "denied", label: "Privada", grants: [] },
    ]),
  );
  const sources = createChatSources(
    store.chats,
    sourcePolicy({ AGOS_MCP_POLICY_FILE: policyFile, AGOS_MCP_CREDENTIAL_TEST: "fixture-secret" }),
  );
  const five = { ...pinned(inventario), sources: ["guess", "east", "denied", "north", "south"] };
  const agent = (workspaceId: string) => chatAgent(five, sources.list(owner, workspaceId), true);
  assert.deepEqual(agent(bodega.id), {
    name: "Inventario",
    starters: ["¿Cuántas cajas quedan?"],
    sources: ["east", "north"],
    unavailableSources: 2,
    enabled: true,
  });
  assert.deepEqual(agent(taller.id).sources, []);
  assert.equal(agent(taller.id).unavailableSources, 5);
  assert.equal(JSON.stringify(agent(bodega.id)).includes("Cita la fuente"), false);
});

test("an upgraded database keeps its chats without a profile and they still take turns", (t) => {
  const dir = mkdtempSync(join(homedir(), ".agos-profiles-upgrade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "control.sqlite");
  const [org, userId, workspace, chat] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  {
    using db = new DatabaseSync(path);
    for (const migration of migrations.slice(0, -1)) {
      if (typeof migration === "string") db.exec(migration);
      else migration(db);
    }
    db.exec(`PRAGMA user_version = ${migrations.length - 1}`);
    db.prepare("INSERT INTO org (org_id) VALUES (?)").run(org);
    db.prepare(
      `INSERT INTO user (org_id, id, issuer, subject, email, role)
       VALUES (?, ?, 'https://issuer.example', 'owner', 'owner@example.test', 'member')`,
    ).run(org, userId);
    db.prepare("INSERT INTO workspace (org_id, id, name, owner_id) VALUES (?, ?, 'Personal', ?)").run(
      org,
      workspace,
      userId,
    );
    db.prepare(
      `INSERT INTO chat (org_id, id, workspace_id, owner_id, title, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'Mudanza', 1, 2)`,
    ).run(org, chat, workspace, userId);
    db.prepare(
      `INSERT INTO chat_turn (org_id, chat_id, sequence, id, request_id, state, user_message, assistant_message, created_at, updated_at)
       VALUES (?, ?, 1, ?, 'r1', 'completed', 'Hola', 'Hola desde el modelo local.', 1, 2)`,
    ).run(org, chat, randomUUID());
  }
  const store = reopen(t, path, agentProfiles({}));
  const scope = store.localOrg();
  const token = store.identity.signIn(
    scope,
    "https://issuer.example",
    "owner",
    "owner@example.test",
    "member",
    Date.now() + 60_000,
  );
  const owner = store.identity.authenticate(scope, "https://issuer.example", "session", token);
  assert.ok(owner);
  assert.equal(store.chats.pinnedProfile(owner, chat), undefined);
  assert.equal(store.chats.getChat(owner, chat)?.turns.length, 1);
  const turn = store.chats.beginTurn(owner, chat, "r2", "Sigue", [], true, () => true);
  assert.ok(turn.status === "started");
  assert.equal(turn.history.length, 3);
});
