import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { type AgentProfile, agentProfiles } from "@ag-os/agent";
import { createChatSources, sourcePolicy } from "./chat-sources.ts";
import { agentListing } from "./shell-http.ts";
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
