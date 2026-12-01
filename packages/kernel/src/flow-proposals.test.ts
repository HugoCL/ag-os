import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import type { Identity, OrgId } from "@ag-os/protocol";
import { StoreInputError } from "@ag-os/protocol";
import { key, type Source } from "./chat-sources.ts";
import { effectiveRequirements, mcpSource, requirementsOf } from "./data-requirements.ts";
import { PROPOSAL_UNAVAILABLE } from "./flows.ts";
import { migrate, migrations } from "./migrations.ts";
import { Store } from "./store.ts";

const ref = "AGOS_MCP_CREDENTIAL_NORTH";
const north: Source = {
  id: "north",
  label: "Norte",
  endpoint: "https://north.example/mcp",
  method: "read_inventory",
  credentialEnv: ref,
  grants: [],
};
const northRequirement = mcpSource({ sourceId: "north", sourceKey: key(north), credentialRef: ref, label: "Norte" });

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(homedir(), ".agos-proposals-"));
  const file = join(dir, "control.sqlite");
  const store = new Store(file, { freeDiskFraction: () => 1 });
  const db = new DatabaseSync(file);
  t.after(async () => {
    db.close();
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const signIn = (org: OrgId, subject: string) => {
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
  const org = store.createOrg();
  const owner = signIn(org, "owner");
  const neighbor = signIn(org, "neighbor");
  const outsider = signIn(store.createOrg(), "outsider");
  const workspace = store.createWorkspace(owner, "Taller");
  const neighborWorkspace = store.createWorkspace(neighbor, "Vecino");
  const bundle = (user: Identity) =>
    store.uploadBundle(user, "main.js", [{ path: "main.js", bytes: Buffer.from("export default {}") }]).id;
  const app = (name: string, workspaceId = workspace.id, user: Identity = owner) =>
    store.createApp(user, name, workspaceId, bundle(user), "container").id;
  const chat = (user: Identity = owner, workspaceId = workspace.id) => {
    const created = store.chats.createChat(user, { workspaceId });
    assert.ok(created);
    return created.id;
  };
  /** A chat that read the north source, as a sourced turn records it. */
  const sourcedChat = () => {
    const id = chat();
    const started = store.chats.beginTurn(owner, id, "read", "Consulta", ["north"]);
    assert.equal(started.status, "started");
    const recorded = store.chats.recordSource(owner, id, started.turn.id, {
      sourceId: "north",
      sourceKey: key(north),
      credentialRef: ref,
      label: "Norte",
      excerpt: "18 cajas",
    });
    assert.ok(recorded);
    assert.ok(store.chats.finishTurn(org, id, started.turn.id, "completed", "Hay 18 cajas."));
    return id;
  };
  const count = (table: string) => Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n);
  const version = (appId: string) =>
    Number(db.prepare("SELECT requirement_version AS v FROM app WHERE id = ?").get(appId)?.v);
  return {
    store,
    db,
    org,
    owner,
    neighbor,
    outsider,
    workspace,
    neighborWorkspace,
    app,
    chat,
    sourcedChat,
    count,
    version,
  };
}

const invoke = (appId: string, id = "agregar") => ({
  id,
  kind: "app.invoke",
  appId,
  method: "add",
  arguments: [{ constant: "Revisar el correo" }],
});
const flowOf = (...appIds: string[]) => ({
  version: 1,
  nodes: [{ id: "inicio", kind: "trigger.manual" }, ...appIds.map((appId, index) => invoke(appId, `paso${index}`))],
  edges: appIds.map((_, index) => ({ from: index === 0 ? "inicio" : `paso${index - 1}`, to: `paso${index}` })),
});

const refusal = (message: string | RegExp) => (error: unknown) =>
  error instanceof StoreInputError &&
  (typeof message === "string" ? error.message === message : message.test(error.message));

test("a valid proposal is stored for the chat's owner and creates, enables, and runs nothing", (t) => {
  const f = fixture(t);
  const appId = f.app("Lista");
  const chatId = f.chat();
  const proposal = f.store.flows.propose(f.owner, chatId, flowOf(appId));
  assert.equal(proposal.state, "proposed");
  assert.equal(proposal.chatId, chatId);
  assert.equal(proposal.flowId, null);
  assert.equal(proposal.sourced, false);
  assert.deepEqual(proposal.spec, flowOf(appId));
  assert.deepEqual(f.store.flows.proposals(f.owner, chatId), [
    { id: proposal.id, state: "proposed", flowId: null, steps: 1, trigger: "trigger.manual" },
  ]);
  assert.equal(f.count("flow"), 0, "no flow");
  assert.equal(f.count("flow_run"), 0, "no run");
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM audit_event WHERE kind LIKE 'flow.%'").get()?.n, 0);
});

test("a hostile FlowSpec is refused and stores no proposal", (t) => {
  const f = fixture(t);
  const appId = f.app("Lista");
  const chatId = f.chat();
  const valid = flowOf(appId);
  const hostile: unknown[] = [
    null,
    "export default {}",
    { ...valid, version: 2 },
    { ...valid, code: "fetch('https://example.test')" },
    { ...valid, nodes: [...valid.nodes, { id: "x", kind: "script", source: "while(true){}" }] },
    { ...valid, edges: [...valid.edges, { from: "paso0", to: "inicio" }] },
    { ...valid, nodes: [...valid.nodes, { ...invoke(appId, "paso0") }] },
    {
      ...valid,
      nodes: [
        { id: "inicio", kind: "trigger.manual" },
        { ...invoke(appId, "paso0"), grants: ["NETWORK"] },
      ],
    },
    flowOf(...Array.from({ length: 50 }, () => appId)),
    { ...valid, nodes: [valid.nodes[0], { ...invoke(appId, "paso0"), arguments: [{ constant: "x".repeat(40_000) }] }] },
  ];
  for (const spec of hostile) {
    assert.throws(
      () => f.store.flows.propose(f.owner, chatId, spec),
      StoreInputError,
      JSON.stringify(spec)?.slice(0, 80),
    );
  }
  assert.equal(f.count("flow_proposal"), 0);
  assert.equal(f.store.flows.propose(f.owner, chatId, valid).state, "proposed", "control: the valid spec is stored");
});

test("propose holds the agent tool's limits that the full parser allows, and confirm still takes them", (t) => {
  const f = fixture(t);
  const appId = f.app("Lista");
  const resourceId = f.store.createResource(f.owner, f.workspace.id, "kv").id;
  const chatId = f.chat();
  const withArguments = (args: unknown[]) => ({
    ...flowOf(appId),
    nodes: [
      { id: "inicio", kind: "trigger.manual" },
      { ...invoke(appId, "paso0"), arguments: args },
    ],
  });
  const branchOn = (value: unknown) => ({
    version: 1,
    nodes: [
      { id: "inicio", kind: "trigger.manual" },
      {
        id: "elegir",
        kind: "branch",
        cases: [{ read: { source: "input", pointer: "/a" }, compare: "equals", value, to: "paso0" }],
      },
      invoke(appId, "paso0"),
    ],
    edges: [
      { from: "inicio", to: "elegir" },
      { from: "elegir", to: "paso0" },
    ],
  });
  // A chain of approvals from the trigger, plus edges that skip ahead from the trigger, up to `count` edges.
  const edges = (count: number) => {
    const ids = ["inicio", ...Array.from({ length: 49 }, (_, index) => `aprobar${index}`)];
    const chain = ids.slice(1).map((to, index) => ({ from: ids[index] as string, to }));
    const skips = ids.slice(2).flatMap((to, index) => ids.slice(0, index + 1).map((from) => ({ from, to })));
    return {
      version: 1,
      nodes: [{ id: "inicio", kind: "trigger.manual" }, ...ids.slice(1).map((id) => ({ id, kind: "approval" }))],
      edges: [...chain, ...skips].slice(0, count),
    };
  };
  const change = {
    version: 1,
    nodes: [
      { id: "inicio", kind: "trigger.change", watch: { kind: "kv", resourceId, keys: ["items"] } },
      invoke(appId, "paso0"),
    ],
    edges: [{ from: "inicio", to: "paso0" }],
  };
  const constant = { constant: "x" };
  const limits: [string, unknown, unknown, string][] = [
    ["a change trigger", change, flowOf(appId), "Una propuesta no puede usar un disparador de cambios."],
    [
      "an object constant",
      withArguments([{ constant: { a: 1 } }]),
      withArguments([{ constant: "a" }, { constant: 1 }, { constant: true }, { constant: null }]),
      "Una constante de la propuesta debe ser texto, número, booleano o null.",
    ],
    [
      "an array constant in a branch",
      branchOn([1]),
      branchOn(1),
      "Una constante de la propuesta debe ser texto, número, booleano o null.",
    ],
    [
      "9 arguments",
      withArguments(Array.from({ length: 9 }, () => constant)),
      withArguments(Array.from({ length: 8 }, () => constant)),
      "Un paso de la propuesta tiene más de 8 argumentos.",
    ],
    ["101 edges", edges(101), edges(100), "La propuesta tiene más de 100 aristas."],
  ];
  for (const [label, refused, accepted, message] of limits) {
    assert.ok(f.store.flows.create(f.owner, f.workspace.id, label, refused), `the full parser takes ${label}`);
    assert.throws(() => f.store.flows.propose(f.owner, chatId, refused), refusal(message), label);
    assert.equal(f.count("flow_proposal"), 0, label);
    const control = f.store.flows.propose(f.owner, chatId, accepted);
    assert.equal(control.state, "proposed", `control at the limit of ${label}`);
    f.db.prepare("DELETE FROM flow_proposal").run();
  }
  // The owner may still add a change trigger on the canvas before confirming.
  const proposal = f.store.flows.propose(f.owner, chatId, flowOf(appId));
  assert.equal(f.store.flows.confirmProposal(f.owner, proposal.id, "Cambios", change).enabled, false);
});

test("an App of another workspace is refused, and an App of the chat's workspace is accepted", (t) => {
  const f = fixture(t);
  const mine = f.app("Mía");
  const elsewhere = f.app("Otra", f.store.createWorkspace(f.owner, "Otro").id);
  const neighbors = f.app("Vecina", f.neighborWorkspace.id, f.neighbor);
  const chatId = f.chat();
  for (const appId of [elsewhere, neighbors]) {
    assert.throws(
      () => f.store.flows.propose(f.owner, chatId, flowOf(appId)),
      refusal("La app no pertenece a este workspace."),
    );
  }
  assert.equal(f.count("flow_proposal"), 0);
  const proposal = f.store.flows.propose(f.owner, chatId, flowOf(mine));
  assert.equal(proposal.state, "proposed", "control");
  assert.throws(
    () => f.store.flows.confirmProposal(f.owner, proposal.id, "Correo", flowOf(elsewhere)),
    refusal("La app no pertenece a este workspace."),
    "an edit at confirm is parsed against the proposal's workspace",
  );
  assert.equal(f.count("flow"), 0);
  assert.equal(f.store.flows.confirmProposal(f.owner, proposal.id, "Correo", flowOf(mine)).enabled, false, "control");
});

test("a non-owner, another org, and a missing id get the same refusal at every entry point, and the owner is the control", async (t) => {
  const f = fixture(t);
  const appId = f.app("Lista");
  const chatId = f.chat();
  const proposal = f.store.flows.propose(f.owner, chatId, flowOf(appId));
  const spec = flowOf(appId);
  for (const user of [f.neighbor, f.outsider]) {
    assert.throws(() => f.store.flows.propose(user, chatId, spec), refusal("Chat no disponible."));
    assert.deepEqual(f.store.flows.proposals(user, chatId), []);
  }
  for (const [user, id] of [
    [f.neighbor, proposal.id],
    [f.outsider, proposal.id],
    [f.owner, "00000000-0000-4000-8000-000000000000"],
  ] as const) {
    assert.throws(() => f.store.flows.proposal(user, id), refusal(PROPOSAL_UNAVAILABLE));
    assert.throws(() => f.store.flows.confirmProposal(user, id, "Flujo", spec), refusal(PROPOSAL_UNAVAILABLE));
    assert.throws(() => f.store.flows.cancelProposal(user, id), refusal(PROPOSAL_UNAVAILABLE));
  }
  // A workspace that left the proposer is another person's workspace now.
  const moved = f.store.flows.propose(f.owner, chatId, spec);
  f.db.prepare("UPDATE workspace SET owner_id = ? WHERE id = ?").run(f.neighbor.id, f.workspace.id);
  assert.throws(() => f.store.flows.confirmProposal(f.owner, moved.id, "Flujo", spec), refusal(PROPOSAL_UNAVAILABLE));
  f.db.prepare("UPDATE workspace SET owner_id = ? WHERE id = ?").run(f.owner.id, f.workspace.id);
  assert.equal(f.count("flow"), 0, "no refusal created a flow");

  assert.equal(f.store.flows.proposal(f.owner, proposal.id).state, "proposed", "control: the owner reads it");
  const flow = f.store.flows.confirmProposal(f.owner, proposal.id, "Correo", spec);
  assert.equal(flow.enabled, false);
  assert.equal(f.store.flows.cancelProposal(f.owner, moved.id).state, "cancelled", "control: the owner cancels");
});

test("confirming creates the flow disabled with that version, once, and a cancelled proposal stays cancelled", async (t) => {
  const f = fixture(t);
  const appId = f.app("Lista");
  const chatId = f.chat();
  const proposal = f.store.flows.propose(f.owner, chatId, flowOf(appId));
  const edited = flowOf(appId, appId);
  const flow = f.store.flows.confirmProposal(f.owner, proposal.id, "Correo", edited);
  assert.deepEqual(
    { name: flow.name, enabled: flow.enabled, version: flow.version, workspaceId: flow.workspaceId },
    { name: "Correo", enabled: false, version: 1, workspaceId: f.workspace.id },
  );
  assert.deepEqual(f.store.flows.read(f.owner, flow.id).spec, edited, "the owner's edit is version 1");
  assert.deepEqual(f.store.flows.confirmProposal(f.owner, proposal.id, "Otro", flowOf(appId)), flow, "idempotent");
  assert.equal(f.count("flow"), 1);
  const stored = f.store.flows.proposal(f.owner, proposal.id);
  assert.deepEqual([stored.state, stored.flowId], ["confirmed", flow.id]);
  assert.throws(() => f.store.flows.cancelProposal(f.owner, proposal.id), refusal("La propuesta ya se confirmó."));
  await assert.rejects(() => f.store.flows.run(f.owner, flow.id), refusal("El flujo está deshabilitado."));

  const dropped = f.store.flows.propose(f.owner, chatId, flowOf(appId));
  assert.equal(f.store.flows.cancelProposal(f.owner, dropped.id).state, "cancelled");
  assert.throws(
    () => f.store.flows.confirmProposal(f.owner, dropped.id, "Correo", flowOf(appId)),
    refusal("La propuesta ya no se puede confirmar."),
  );
  assert.throws(
    () =>
      f.store.flows.confirmProposal(
        f.owner,
        f.store.flows.propose(f.owner, chatId, flowOf(appId)).id,
        "",
        flowOf(appId),
      ),
    refusal("Nombre no válido."),
  );
  assert.equal(f.count("flow"), 1);
});

test("a sourced chat's requirements are copied onto the flow in the confirm's transaction, and grow no App while it is disabled", (t) => {
  const f = fixture(t);
  const appId = f.app("Lista");
  const chatId = f.sourcedChat();
  assert.deepEqual(requirementsOf(f.db, f.org, { kind: "chat", id: chatId }), [northRequirement]);
  const proposal = f.store.flows.propose(f.owner, chatId, flowOf(appId));
  assert.equal(proposal.sourced, true);

  // A failure at the last write of the confirm rolls back the flow and its requirement rows.
  f.db.exec(`CREATE TRIGGER fail_confirm BEFORE UPDATE ON flow_proposal BEGIN SELECT RAISE(ABORT, 'fixture'); END`);
  assert.throws(() => f.store.flows.confirmProposal(f.owner, proposal.id, "Correo", flowOf(appId)), /fixture/);
  assert.equal(f.count("flow"), 0);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM data_requirement WHERE subject_kind = 'flow'").get()?.n, 0);
  assert.equal(f.store.flows.proposal(f.owner, proposal.id).state, "proposed");
  f.db.exec("DROP TRIGGER fail_confirm");

  const flow = f.store.flows.confirmProposal(f.owner, proposal.id, "Correo", flowOf(appId));
  assert.equal(flow.enabled, false);
  assert.deepEqual(requirementsOf(f.db, f.org, { kind: "flow", id: flow.id }), [northRequirement]);
  assert.equal(f.store.flows.read(f.owner, flow.id).sourced, true, "the canvas can warn before Activar");
  assert.deepEqual(effectiveRequirements(f.db, f.org, appId), [], "the disabled flow grows no App");
  assert.equal(f.version(appId), 0);
  assert.equal(f.count("flow_requirement_link"), 0);
});

test("enabling a sourced flow's version carries its requirements to every App it invokes and downstream", async (t) => {
  const f = fixture(t);
  const first = f.app("Primera");
  const second = f.app("Segunda");
  const bystander = f.app("Ajena");
  const chatId = f.sourcedChat();
  const proposal = f.store.flows.propose(f.owner, chatId, flowOf(first, second));
  const flow = f.store.flows.confirmProposal(f.owner, proposal.id, "Correo", flowOf(first, second));
  await f.store.flows.enable(f.owner, flow.id);
  for (const appId of [first, second]) {
    assert.deepEqual(effectiveRequirements(f.db, f.org, appId), [northRequirement], appId);
    assert.equal(f.version(appId), 1, "the growth helper bumped it");
  }
  assert.deepEqual(effectiveRequirements(f.db, f.org, bystander), [], "control: an App the flow does not invoke");
  assert.equal(f.version(bystander), 0);
  assert.equal(
    f.db.prepare("SELECT count(*) AS n FROM data_requirement WHERE subject_kind = 'app'").get()?.n,
    0,
    "no rows are copied onto the Apps",
  );
  await f.store.flows.enable(f.owner, flow.id);
  assert.equal(f.version(first), 1, "enabling the same version again grows nothing");
});

test("a plain list a sourced flow invokes turns private but keeps the capacity of its template", async (t) => {
  const f = fixture(t);
  const draft = f.store.appDrafts.create(f.owner, f.chat(), {
    version: 1,
    kind: "checklist",
    title: "Mudanza",
    items: ["cajas"],
  });
  assert.ok(draft);
  const created = f.store.appDrafts.confirm(f.owner, draft.draftId);
  assert.ok(typeof created === "object");
  const { appId } = created;
  assert.deepEqual(f.store.appDrafts.app(f.owner, appId), { id: appId, private: false, capacity: 20 });
  const proposal = f.store.flows.propose(f.owner, f.sourcedChat(), flowOf(appId));
  const flow = f.store.flows.confirmProposal(f.owner, proposal.id, "Correo", flowOf(appId));
  await f.store.flows.enable(f.owner, flow.id);
  assert.deepEqual(effectiveRequirements(f.db, f.org, appId), [northRequirement]);
  assert.deepEqual(
    f.store.appDrafts.app(f.owner, appId),
    { id: appId, private: true, capacity: 20 },
    "the template still refuses a 21st item, so the Shell offers no Añadir at 20",
  );
});

test("control: an unsourced chat's flow carries no requirements and links nothing when enabled", async (t) => {
  const f = fixture(t);
  const appId = f.app("Lista");
  const proposal = f.store.flows.propose(f.owner, f.chat(), flowOf(appId));
  const flow = f.store.flows.confirmProposal(f.owner, proposal.id, "Correo", flowOf(appId));
  await f.store.flows.enable(f.owner, flow.id);
  assert.deepEqual(requirementsOf(f.db, f.org, { kind: "flow", id: flow.id }), []);
  assert.equal(f.count("flow_requirement_link"), 0);
  assert.deepEqual(effectiveRequirements(f.db, f.org, appId), []);
  assert.equal(f.version(appId), 0);
});

test("requirements stay after the chat is deleted, before or after the confirm", async (t) => {
  const f = fixture(t);
  const appId = f.app("Lista");
  const chatId = f.sourcedChat();
  const before = f.store.flows.propose(f.owner, chatId, flowOf(appId));
  const after = f.store.flows.propose(f.owner, chatId, flowOf(appId));
  const confirmed = f.store.flows.confirmProposal(f.owner, before.id, "Antes", flowOf(appId));
  assert.equal(f.store.chats.deleteChat(f.owner, chatId), "deleted");
  assert.deepEqual(requirementsOf(f.db, f.org, { kind: "flow", id: confirmed.id }), [northRequirement]);
  const late = f.store.flows.confirmProposal(f.owner, after.id, "Después", flowOf(appId));
  assert.deepEqual(
    requirementsOf(f.db, f.org, { kind: "flow", id: late.id }),
    [northRequirement],
    "a proposal confirmed after its chat was deleted is still sourced",
  );
  await f.store.flows.enable(f.owner, confirmed.id);
  assert.deepEqual(effectiveRequirements(f.db, f.org, appId), [northRequirement]);
});

test("a later version of a sourced flow still carries its requirements to the Apps it invokes", async (t) => {
  const f = fixture(t);
  const first = f.app("Primera");
  const later = f.app("Posterior");
  const proposal = f.store.flows.propose(f.owner, f.sourcedChat(), flowOf(first));
  const flow = f.store.flows.confirmProposal(f.owner, proposal.id, "Correo", flowOf(first));
  await f.store.flows.enable(f.owner, flow.id);
  f.store.flows.update(f.owner, flow.id, flowOf(later));
  assert.deepEqual(effectiveRequirements(f.db, f.org, later), [], "saving a version grows nothing");
  await f.store.flows.enable(f.owner, flow.id, 2);
  assert.deepEqual(effectiveRequirements(f.db, f.org, later), [northRequirement]);
  assert.deepEqual(effectiveRequirements(f.db, f.org, first), [northRequirement], "the first version's link stays");
  assert.deepEqual(requirementsOf(f.db, f.org, { kind: "flow", id: flow.id }), [northRequirement]);
});

test("upgrading keeps every data requirement in order and admits a flow subject", (t) => {
  const dir = mkdtempSync(join(homedir(), ".agos-proposals-migrate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(join(dir, "control.sqlite"));
  t.after(() => db.close());
  migrate(db, migrations.length - 1);
  assert.throws(
    () =>
      db.prepare("INSERT INTO data_requirement VALUES ('org', 'flow', 'f', 'mcp_source', 's', 'k', 'r', 'l', 1)").run(),
    /CHECK constraint failed|FOREIGN KEY/,
  );
  db.exec("PRAGMA foreign_keys = OFF");
  const insert = db.prepare("INSERT INTO data_requirement VALUES ('org', ?, ?, 'mcp_source', 's', 'k', 'r', 'l', ?)");
  insert.run("app", "b", 5);
  insert.run("chat", "a", 5);
  insert.run("resource", "c", 1);
  const before = db.prepare("SELECT rowid, * FROM data_requirement ORDER BY rowid").all();
  migrate(db);
  assert.deepEqual(db.prepare("SELECT rowid, * FROM data_requirement ORDER BY rowid").all(), before);
  insert.run("flow", "f", 6);
  assert.throws(() => insert.run("flow", "f", 7), /UNIQUE/, "the identity index is back");
  assert.throws(() => insert.run("proposal", "p", 7), /CHECK constraint failed/);
});
