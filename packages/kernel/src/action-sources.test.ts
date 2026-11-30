import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import type { AppId, Identity, JsonValue, ProcessId } from "@ag-os/protocol";
import type { AppDrafts } from "./app-drafts.ts";
import { key, type PolicySnapshot, type Source } from "./chat-sources.ts";
import {
  effectiveRequirements,
  mcpSource,
  recordRequirements,
  requirementRef,
  SOURCES_DENIED,
} from "./data-requirements.ts";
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
const items = [{ text: "18 cajas del almacén norte", done: false }];

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(homedir(), ".agos-actions-"));
  const file = join(dir, "control.sqlite");
  const store = new Store(file);
  const db = new DatabaseSync(file);
  t.after(async () => {
    db.close();
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const org = store.createOrg();
  const person = (subject: string, role: Identity["role"]) => {
    const token = store.identity.signIn(
      org,
      "https://issuer.example",
      subject,
      `${subject}@example.test`,
      role,
      Date.now() + 60_000,
    );
    const user = store.identity.authenticate(org, "https://issuer.example", "session", token);
    assert.ok(user);
    return user;
  };
  const owner = person("owner", "member");
  const admin = person("admin", "admin");
  const entitled = person("entitled", "admin");
  const workspace = store.createWorkspace(owner, "Inventario");
  const entitledWorkspace = store.createWorkspace(entitled, "Mesa de la admin");
  const bundle = store.uploadBundle(owner, "main.js", [
    { path: "main.js", bytes: Buffer.from("export default class {}") },
  ]);
  const policy: PolicySnapshot = {
    sources: [{ ...north, grants: [{ orgId: org, workspaceId: entitledWorkspace.id, userId: entitled.id }] }],
    credential: (source) => (source.credentialEnv === ref ? "secret" : undefined),
  };
  let reads = 0;
  const snapshot = () => {
    reads += 1;
    return policy;
  };
  return { store, db, org, owner, admin, entitled, workspace, bundle, policy, snapshot, reads: () => reads };
}

type Fixture = ReturnType<typeof fixture>;

const rows =
  (selected: string[]): Parameters<AppDrafts["createFromSource"]>[3] =>
  (_user, _chatId, selection) => ({
    provenance: { ...selection, sourceId: "north", sourceKey: key(north), turnId: "turn" },
    rows: selected,
  });

function sourcedApp({ store, owner, workspace }: Fixture) {
  const chat = store.chats.createChat(owner, { workspaceId: workspace.id });
  assert.ok(chat);
  const started = store.chats.beginTurn(owner, chat.id, "request", "Consulta", ["north"]);
  assert.equal(started.status, "started");
  const recorded = store.chats.recordSource(owner, chat.id, started.turn.id, {
    sourceId: "north",
    sourceKey: key(north),
    credentialRef: ref,
    label: "Norte",
    excerpt: "18 cajas del almacén norte",
    rows: ["18 cajas del almacén norte"],
  });
  assert.ok(recorded);
  assert.ok(store.chats.finishTurn(owner.orgId, chat.id, started.turn.id, "completed", "Hay 18 cajas."));
  const selected = ["18 cajas del almacén norte"];
  const draft = store.appDrafts.createFromSource(
    owner,
    chat.id,
    { resultId: recorded.id, rowIds: [0] },
    rows(selected),
  );
  assert.ok(draft);
  const confirmed = store.appDrafts.confirm(owner, draft.id, rows(selected));
  assert.ok(typeof confirmed === "object");
  return confirmed.appId;
}

const bindingOf = (db: DatabaseSync, appId: string, binding: string) =>
  db
    .prepare("SELECT id, resource_id AS resourceId FROM capability_grant WHERE app_id = ? AND binding = ?")
    .get(appId, binding) as {
    id: string;
    resourceId: string;
  };

async function propose({ store, owner }: Fixture, appId: AppId, binding: string, method: string, args: JsonValue[]) {
  const { process } = store.startProcess(owner, appId);
  const result = await store.dispatch(owner.orgId, process.id as ProcessId, binding, method, args);
  assert.equal(result.status, "pending");
  return result.actionId;
}

/** A checklist write on a sourced App, whose ITEMS grant needs approval, carries the whole item list. */
async function pendingChecklistWrite(f: Fixture) {
  const appId = sourcedApp(f);
  f.db.prepare("UPDATE capability_grant SET approval = 'manual' WHERE app_id = ? AND binding = 'ITEMS'").run(appId);
  const actionId = await propose(f, appId, "ITEMS", "put", ["items", items]);
  return { appId, actionId };
}

const audit = (f: Fixture, kind: string) => f.store.listAudit(f.org).filter((event) => event.kind === kind);

test("a checklist write on a sourced App shows its item list to its owner and hides it from an org admin without a grant", async (t) => {
  const f = fixture(t);
  const { actionId } = await pendingChecklistWrite(f);

  const [asOwner] = f.store.listActions(f.owner, undefined, f.snapshot);
  assert.deepEqual(asOwner?.args, ["items", items]);
  assert.equal(asOwner?.state, "proposed");

  const [asAdmin, ...rest] = f.store.listActions(f.admin, undefined, f.snapshot);
  assert.equal(rest.length, 0);
  assert.equal(asAdmin?.id, actionId);
  assert.equal(asAdmin?.method, "put");
  assert.equal(asAdmin?.state, "proposed");
  assert.deepEqual(asAdmin?.args, []);
  assert.doesNotMatch(JSON.stringify(asAdmin), /cajas|north|Norte/);

  assert.deepEqual(f.store.listActions(f.admin, undefined, f.snapshot)[0]?.args, [], "stable across calls");
  assert.deepEqual(f.store.listActions(f.owner, undefined, f.snapshot)[0]?.args, ["items", items], "control: owner");
});

test("an org admin without a grant cannot decide a sourced action, and the refusal and audit name nothing", async (t) => {
  const f = fixture(t);
  const { appId, actionId } = await pendingChecklistWrite(f);
  const [requirement] = effectiveRequirements(f.db, f.org, appId);
  assert.ok(requirement);

  for (const decision of ["approve", "deny", "retry", "drop"] as const) {
    await assert.rejects(
      f.store.decideAction(f.admin, actionId, decision, f.snapshot),
      (error: Error) => error.message === SOURCES_DENIED,
      decision,
    );
  }
  const refused = audit(f, "action.refused");
  assert.equal(refused.length, 4);
  assert.deepEqual(refused[0]?.detail, { requirement: requirementRef(requirement) });
  assert.equal(refused[0]?.subjectId, actionId);
  assert.equal(refused[0]?.actorId, f.admin.id);
  const trace = JSON.stringify([SOURCES_DENIED, f.store.listAudit(f.org)]);
  for (const secret of ["north", "Norte", key(north), ref, "cajas", "secret"]) {
    assert.ok(!trace.includes(secret), `the refusal and the audit log never carry ${secret}`);
  }
  assert.equal(f.store.listActions(f.owner, undefined, f.snapshot)[0]?.state, "proposed", "nothing moved");
  assert.equal(audit(f, "action.transition").length, 1, "only the proposal");
});

test("an approved action stays hidden and undecidable for the admin, including the repeat of an approval", async (t) => {
  const f = fixture(t);
  const { actionId } = await pendingChecklistWrite(f);
  assert.equal((await f.store.decideAction(f.owner, actionId, "approve", f.snapshot)).state, "applied");
  await assert.rejects(f.store.decideAction(f.admin, actionId, "approve", f.snapshot), { message: SOURCES_DENIED });
  assert.deepEqual(f.store.listActions(f.admin, undefined, f.snapshot)[0]?.args, []);
  assert.deepEqual(f.store.listActions(f.owner, undefined, f.snapshot)[0]?.args, ["items", items]);
});

test("control: an admin with a policy grant on a workspace they own sees the arguments and decides", async (t) => {
  const f = fixture(t);
  const { actionId } = await pendingChecklistWrite(f);
  assert.deepEqual(f.store.listActions(f.entitled, undefined, f.snapshot)[0]?.args, ["items", items]);
  assert.equal((await f.store.decideAction(f.entitled, actionId, "approve", f.snapshot)).state, "applied");
  assert.equal(audit(f, "action.refused").length, 0);
});

test("a policy edit takes effect on the next list and decision", async (t) => {
  const f = fixture(t);
  const { actionId } = await pendingChecklistWrite(f);
  assert.deepEqual(f.store.listActions(f.entitled, undefined, f.snapshot)[0]?.args, ["items", items]);
  const removed = () => ({ ...f.policy, sources: [] });
  assert.deepEqual(f.store.listActions(f.entitled, undefined, removed)[0]?.args, []);
  await assert.rejects(f.store.decideAction(f.entitled, actionId, "deny", removed), { message: SOURCES_DENIED });
  const disabled = () => ({ ...f.policy, sources: f.policy.sources.map((source) => ({ ...source, disabled: true })) });
  assert.deepEqual(f.store.listActions(f.entitled, undefined, disabled)[0]?.args, []);
  assert.equal((await f.store.decideAction(f.entitled, actionId, "deny", f.snapshot)).state, "denied");
});

test("an approval that applies after the admin loses the policy grant returns no arguments, and the decision stands", async (t) => {
  const f = fixture(t);
  const { actionId } = await pendingChecklistWrite(f);
  let reads = 0;
  const losesGrantAfterDecision = () => {
    reads += 1;
    return reads === 1 ? f.policy : { ...f.policy, sources: [] };
  };
  const decided = await f.store.decideAction(f.entitled, actionId, "approve", losesGrantAfterDecision);
  assert.equal(decided.state, "applied", "the decision was authorized when made");
  assert.deepEqual(decided.args, []);
  assert.equal(reads, 2, "the check ran again once the apply finished");
  assert.deepEqual(f.store.listActions(f.owner, undefined, f.snapshot)[0]?.args, ["items", items], "control: owner");
  assert.deepEqual((await f.store.decideAction(f.owner, actionId, "approve", f.snapshot)).args, ["items", items]);
});

test("an approval whose workspace changes owner while it applies returns no arguments to the former owner", async (t) => {
  const f = fixture(t);
  const { actionId } = await pendingChecklistWrite(f);
  const decision = f.store.decideAction(f.owner, actionId, "approve", f.snapshot);
  f.db.prepare("UPDATE workspace SET owner_id = ? WHERE org_id = ? AND id = ?").run(f.admin.id, f.org, f.workspace.id);
  const decided = await decision;
  assert.equal(decided.state, "applied", "the decision was authorized when made");
  assert.deepEqual(decided.args, []);
  assert.deepEqual(f.store.listActions(f.owner, undefined, f.snapshot), [], "the former owner no longer lists it");
  assert.deepEqual(
    f.store.listActions(f.admin, undefined, f.snapshot)[0]?.args,
    ["items", items],
    "control: new owner",
  );
});

test("an approval returns no arguments when a new source requirement becomes reachable while it applies", async (t) => {
  const f = fixture(t);
  const { appId, actionId } = await pendingChecklistWrite(f);
  const extra = f.store.createResource(f.owner, f.workspace.id, "kv");
  const south = mcpSource({
    sourceId: "south",
    sourceKey: "south-key",
    credentialRef: "AGOS_MCP_CREDENTIAL_SOUTH",
    label: "Sur",
  });
  recordRequirements(f.db, f.org, { kind: "resource", id: extra.id }, [south]);
  assert.equal(effectiveRequirements(f.db, f.org, appId).length, 1, "before: the App reaches only north");

  const decision = f.store.decideAction(f.entitled, actionId, "approve", f.snapshot);
  f.store.createGrant(f.owner, appId, extra.id, "EXTRA", ["get"], "manual");
  const decided = await decision;
  assert.equal(effectiveRequirements(f.db, f.org, appId).length, 2, "after: it also reaches south");
  assert.equal(decided.state, "applied", "the decision was authorized when made");
  assert.deepEqual(decided.args, []);
  assert.deepEqual((await f.store.decideAction(f.owner, actionId, "approve", f.snapshot)).args, ["items", items]);
});

test("control: an approval keeps its arguments for an admin who still holds the policy grant", async (t) => {
  const f = fixture(t);
  const { actionId } = await pendingChecklistWrite(f);
  const decided = await f.store.decideAction(f.entitled, actionId, "approve", f.snapshot);
  assert.equal(decided.state, "applied");
  assert.deepEqual(decided.args, ["items", items]);
});

test("an omitted policy snapshot denies every non-owner", async (t) => {
  const f = fixture(t);
  const { actionId } = await pendingChecklistWrite(f);
  assert.deepEqual(f.store.listActions(f.entitled)[0]?.args, []);
  await assert.rejects(f.store.decideAction(f.entitled, actionId, "approve"), { message: SOURCES_DENIED });
  assert.deepEqual(f.store.listActions(f.owner)[0]?.args, ["items", items], "control: owner needs no policy");
});

test("a manual grant on a seeded resource persists its arguments, and an App that reaches sources only through a resource grant is covered", async (t) => {
  const f = fixture(t);
  const appId = sourcedApp(f);
  const { resourceId } = bindingOf(f.db, appId, "ITEMS");
  const holder = f.store.createApp(f.owner, "Otra", f.workspace.id, f.bundle.id, "container");
  assert.deepEqual(effectiveRequirements(f.db, f.org, holder.id), []);
  const grant = f.store.createGrant(f.owner, holder.id, resourceId, "SOURCE", ["get", "put"], "manual");
  const actionId = await propose(f, holder.id, "SOURCE", "put", ["secret-note", { note: "pedido de 18 cajas" }]);

  assert.deepEqual(f.store.listActions(f.owner, undefined, f.snapshot)[0]?.args, [
    "secret-note",
    { note: "pedido de 18 cajas" },
  ]);
  assert.deepEqual(f.store.listActions(f.admin, undefined, f.snapshot)[0]?.args, []);
  await assert.rejects(f.store.decideAction(f.admin, actionId, "approve", f.snapshot), { message: SOURCES_DENIED });
  assert.deepEqual(f.store.listActions(f.entitled, undefined, f.snapshot)[0]?.args, [
    "secret-note",
    { note: "pedido de 18 cajas" },
  ]);

  f.store.revokeGrant(f.owner, grant.id);
  const [revoked] = f.store.listActions(f.admin, undefined, f.snapshot);
  assert.equal(revoked?.state, "denied", "revoking denies the proposal");
  assert.deepEqual(revoked?.args, [], "a revoked grant still counts toward the effective requirements");
  assert.deepEqual(f.store.listActions(f.owner, undefined, f.snapshot)[0]?.args, [
    "secret-note",
    { note: "pedido de 18 cajas" },
  ]);
});

test("an App with no effective requirements behaves as before for owners and admins, and reads no policy", async (t) => {
  const f = fixture(t);
  const app = f.store.createApp(f.owner, "Notas", f.workspace.id, f.bundle.id, "container");
  const resource = f.store.createResource(f.owner, f.workspace.id, "kv");
  f.store.createGrant(f.owner, app.id, resource.id, "NOTES", ["get", "put"], "manual");
  const actionId = await propose(f, app.id, "NOTES", "put", ["a", 1]);
  assert.deepEqual(f.store.listActions(f.owner, undefined, f.snapshot)[0]?.args, ["a", 1]);
  assert.deepEqual(f.store.listActions(f.admin, undefined, f.snapshot)[0]?.args, ["a", 1]);
  assert.equal((await f.store.decideAction(f.admin, actionId, "approve", f.snapshot)).state, "applied");
  assert.equal(f.reads(), 0, "nothing was sourced, so the policy was never read");
});

test("the policy is read at most once per request and only for a non-owner who meets a sourced App", async (t) => {
  const f = fixture(t);
  await pendingChecklistWrite(f);
  await pendingChecklistWrite(f);
  const asOwner = f.store.listActions(f.owner, undefined, f.snapshot);
  assert.equal(asOwner.length, 2);
  assert.equal(f.reads(), 0);
  const asAdmin = f.store.listActions(f.admin, undefined, f.snapshot);
  assert.equal(asAdmin.length, 2);
  assert.ok(asAdmin.every((action) => action.args.length === 0));
  assert.equal(f.reads(), 1, "two sourced Apps share one read");
});

test("a workspace filter does not widen what an admin sees", async (t) => {
  const f = fixture(t);
  await pendingChecklistWrite(f);
  assert.deepEqual(f.store.listActions(f.admin, f.workspace.id, f.snapshot)[0]?.args, []);
  assert.deepEqual(f.store.listActions(f.owner, f.workspace.id, f.snapshot)[0]?.args, ["items", items]);
});

test("the opaque reference hashes the requirement and carries no source field", () => {
  const requirement = mcpSource({ sourceId: "north", sourceKey: key(north), credentialRef: ref, label: "Norte" });
  const hash = requirementRef(requirement);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(hash, requirementRef({ ...requirement, label: "Otro nombre" }), "the label is not part of the identity");
  assert.notEqual(hash, requirementRef({ ...requirement, sourceId: "south" }));
  assert.ok(!hash.includes("north"));
});
