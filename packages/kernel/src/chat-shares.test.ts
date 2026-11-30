import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import type { Identity } from "@ag-os/protocol";
import { key, type Source, sourcePolicy } from "./chat-sources.ts";
import { requirementRef, requirementsOf } from "./data-requirements.ts";
import { migrate } from "./migrations.ts";
import { Store } from "./store.ts";

const ref = "AGOS_MCP_CREDENTIAL_NORTH";
const north: Omit<Source, "grants"> = {
  id: "north",
  label: "Norte",
  endpoint: "https://north.example/mcp",
  method: "read_inventory",
  credentialEnv: ref,
};

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(homedir(), ".agos-chat-shares-"));
  const file = join(dir, "control.sqlite");
  const policyFile = join(dir, "sources.json");
  writeFileSync(policyFile, "[]");
  const store = new Store(file, {
    sources: sourcePolicy({ AGOS_MCP_POLICY_FILE: policyFile, [ref]: "secret" }),
  });
  const db = new DatabaseSync(file);
  t.after(async () => {
    db.close();
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const org = store.createOrg();
  const person = (subject: string) => {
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
    return { user, workspace: store.createWorkspace(user, subject) };
  };
  const owner = person("owner");
  const reader = person("reader");
  const stranger = person("stranger");
  const grantTo = (...people: { user: Identity; workspace: { id: string } }[]) =>
    writeFileSync(
      policyFile,
      JSON.stringify([
        {
          ...north,
          grants: people.map(({ user, workspace }) => ({ orgId: org, workspaceId: workspace.id, userId: user.id })),
        },
      ]),
    );
  const chat = (sourced: boolean) => {
    const created = store.chats.createChat(owner.user, { workspaceId: owner.workspace.id });
    assert.ok(created);
    const started = store.chats.beginTurn(
      owner.user,
      created.id,
      `request-${sourced}`,
      "¿Cuántas cajas?",
      sourced ? ["north"] : [],
    );
    assert.equal(started.status, "started");
    if (sourced) {
      const recorded = store.chats.recordSource(owner.user, created.id, started.turn.id, {
        sourceId: "north",
        sourceKey: key({ ...north, grants: [] }),
        credentialRef: ref,
        label: "Norte",
        excerpt: "18 cajas",
        rows: ["18 cajas"],
      });
      assert.ok(recorded);
    }
    assert.ok(store.chats.finishTurn(org, created.id, started.turn.id, "completed", "Hay 18 cajas."));
    return created.id;
  };
  const share = (chatId: string, to: { user: Identity }) => {
    const preview = store.chatShares.preview(owner.user, chatId);
    assert.equal(preview.status, "ready");
    return store.chatShares.issue(owner.user, chatId, to.user.email, preview.version);
  };
  const audit = () =>
    db
      .prepare(
        "SELECT kind, subject_id AS subject, actor_id AS actor, detail FROM audit_event WHERE kind LIKE 'chat_share.%' ORDER BY sequence",
      )
      .all()
      .map((row) => ({ ...row }));
  return { store, db, org, policyFile, owner, reader, stranger, grantTo, chat, share, audit };
}

test("a sourced snapshot is issued to and read by a teammate who can read its sources, and no one else", (t) => {
  const { store, db, owner, reader, stranger, grantTo, chat, share, audit } = fixture(t);
  grantTo(owner, reader);
  const chatId = chat(true);
  const preview = store.chatShares.preview(owner.user, chatId);
  assert.equal(preview.status, "ready");
  assert.deepEqual(preview.sources, ["Norte"]);
  const [requirement] = requirementsOf(db, owner.user.orgId, { kind: "chat", id: chatId });
  assert.ok(requirement);

  assert.deepEqual(share(chatId, stranger), { status: "recipient_cannot_read" });
  assert.equal(db.prepare("SELECT count(*) AS count FROM recipient_grant").get()?.count, 0, "nothing is issued");

  const issued = share(chatId, reader);
  assert.equal(issued.status, "issued");
  assert.ok("id" in issued);
  assert.deepEqual(store.chatShares.grants.read(reader.user, issued.id), {
    status: "ready",
    payload: preview.snapshot,
  });

  grantTo(owner);
  assert.deepEqual(
    store.chatShares.grants.read(reader.user, issued.id),
    { status: "denied" },
    "the next read sees the edit",
  );
  assert.deepEqual(store.chatShares.grants.read(stranger.user, issued.id), { status: "not_found" });
  assert.equal(store.chatShares.preview(owner.user, chatId).status, "ready", "the owner is never checked");
  grantTo(reader);
  assert.equal(store.chatShares.preview(owner.user, chatId).status, "ready", "the owner is never checked");
  assert.equal(store.chatShares.grants.read(reader.user, issued.id).status, "ready", "nothing is cached");

  const reference = { requirement: requirementRef(requirement) };
  assert.deepEqual(audit(), [
    { kind: "chat_share.refused", subject: stranger.user.id, actor: owner.user.id, detail: JSON.stringify(reference) },
    { kind: "chat_share.create", subject: issued.id, actor: owner.user.id, detail: null },
    { kind: "chat_share.refused", subject: issued.id, actor: reader.user.id, detail: JSON.stringify(reference) },
  ]);
  const logged = JSON.stringify(db.prepare("SELECT * FROM audit_event").all());
  for (const secret of ["north", "Norte", ref, requirement.sourceKey, "18 cajas"]) {
    assert.ok(!logged.includes(secret), `the audit log never holds ${secret}`);
  }
});

test("a source-free snapshot lists no sources and opens with no policy grant", (t) => {
  const { store, owner, reader, chat, share } = fixture(t);
  const chatId = chat(false);
  const preview = store.chatShares.preview(owner.user, chatId);
  assert.ok(preview.status === "ready");
  assert.deepEqual(preview.sources, []);
  const issued = share(chatId, reader);
  assert.ok("id" in issued);
  assert.equal(store.chatShares.grants.read(reader.user, issued.id).status, "ready");
});

test("a snapshot needs every source it was issued with, and only those", (t) => {
  const { store, org, policyFile, owner, reader } = fixture(t);
  const sources = ["north", "south", "east"].map((id) => ({
    ...north,
    id,
    label: id,
    endpoint: `https://${id}.example/mcp`,
  }));
  const grant = (ids: string[]) =>
    writeFileSync(
      policyFile,
      JSON.stringify(
        sources.map((source) => ({
          ...source,
          grants: ids.includes(source.id)
            ? [owner, reader].map(({ user, workspace }) => ({ orgId: org, workspaceId: workspace.id, userId: user.id }))
            : [{ orgId: org, workspaceId: owner.workspace.id, userId: owner.user.id }],
        })),
      ),
    );
  const created = store.chats.createChat(owner.user, { workspaceId: owner.workspace.id });
  assert.ok(created);
  const read = (request: string, ids: string[]) => {
    const started = store.chats.beginTurn(owner.user, created.id, request, "¿Cuántas cajas?", ids);
    assert.equal(started.status, "started");
    for (const id of ids) {
      const source = sources.find((candidate) => candidate.id === id);
      assert.ok(source);
      assert.ok(
        store.chats.recordSource(owner.user, created.id, started.turn.id, {
          sourceId: id,
          sourceKey: key({ ...source, grants: [] }),
          credentialRef: ref,
          label: id,
          excerpt: "18 cajas",
          rows: ["18 cajas"],
        }),
      );
    }
    assert.ok(store.chats.finishTurn(org, created.id, started.turn.id, "completed", "Hay 18 cajas."));
  };

  grant(["north", "south"]);
  read("first", ["north", "south"]);
  const preview = store.chatShares.preview(owner.user, created.id);
  assert.ok(preview.status === "ready");
  assert.deepEqual(preview.sources, ["north", "south"]);
  const issued = store.chatShares.issue(owner.user, created.id, reader.user.email, preview.version);
  assert.ok("id" in issued);

  grant(["north"]);
  assert.deepEqual(
    store.chatShares.grants.read(reader.user, issued.id),
    { status: "denied" },
    "the second source counts",
  );
  grant(["north", "south"]);
  assert.equal(store.chatShares.grants.read(reader.user, issued.id).status, "ready", "control: both sources held");

  read("second", ["east"]);
  assert.equal(
    store.chatShares.grants.read(reader.user, issued.id).status,
    "ready",
    "a source the chat read after issue does not reach the snapshot",
  );
  const later = store.chatShares.preview(owner.user, created.id);
  assert.ok(later.status === "ready");
  assert.deepEqual(later.sources, ["north", "south", "east"]);
  assert.deepEqual(store.chatShares.issue(owner.user, created.id, reader.user.email, later.version), {
    status: "recipient_cannot_read",
  });
});

test("malformed stored requirements deny the recipient and audit an opaque reference", (t) => {
  const { store, db, owner, reader, grantTo, chat, share, audit } = fixture(t);
  grantTo(owner, reader);
  const issued = share(chat(true), reader);
  assert.ok(issued.status === "issued");
  const { id } = issued;
  const read = () => store.chatShares.grants.read(reader.user, id);
  assert.equal(read().status, "ready");

  const update = db.prepare("UPDATE recipient_grant SET requirements = ? WHERE id = ?");
  const stored = db.prepare("SELECT requirements FROM recipient_grant WHERE id = ?").get(id);
  assert.ok(typeof stored?.requirements === "string");
  const [valid] = JSON.parse(stored.requirements);
  const malformed = [
    JSON.stringify({ length: 0, label: "Private source label" }),
    '""',
    '"',
    "[null]",
    JSON.stringify([{ ...valid, credentialRef: 42 }]),
    JSON.stringify([{ ...valid, extra: "Private source label" }]),
  ];
  db.exec("PRAGMA ignore_check_constraints = ON");
  for (const value of malformed) {
    update.run(value, id);
    assert.deepEqual(read(), { status: "denied" });
  }
  db.exec("PRAGMA ignore_check_constraints = OFF");
  assert.throws(() => update.run('{"length":0}', id), /CHECK constraint failed/);

  const refusals = audit().filter(({ kind }) => kind === "chat_share.refused");
  assert.equal(refusals.length, malformed.length);
  for (const { subject, actor, detail } of refusals) {
    assert.equal(subject, id);
    assert.equal(actor, reader.user.id);
    assert.match(String(detail), /^\{"requirement":"[a-f0-9]{64}"\}$/u);
  }
});

function versionBefore(change: (db: DatabaseSync) => boolean) {
  const probe = new DatabaseSync(":memory:");
  try {
    for (let version = 1; ; version++) {
      migrate(probe, version);
      if (change(probe)) return version - 1;
    }
  } finally {
    probe.close();
  }
}

const columns = (db: DatabaseSync, table: string) =>
  db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .map(({ name }) => name as string);

function legacyShares(t: TestContext) {
  const dir = mkdtempSync(join(homedir(), ".agos-chat-shares-upgrade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "control.sqlite");
  const db = new DatabaseSync(file);
  migrate(
    db,
    versionBefore((probe) => columns(probe, "recipient_grant").includes("requirements")),
  );
  const run = (sql: string, ...args: string[]) => db.prepare(sql).run(...args);
  run("INSERT INTO org (org_id) VALUES ('org')");
  for (const id of ["owner", "reader"]) {
    run(
      "INSERT INTO user (org_id, id, issuer, subject, email, role) VALUES ('org', ?, 'iss', ?, ?, 'member')",
      id,
      id,
      `${id}@example.test`,
    );
    run("INSERT INTO workspace (org_id, id, name, owner_id) VALUES ('org', ?, ?, ?)", `ws-${id}`, id, id);
  }
  run("INSERT INTO bundle (org_id, id, manifest, local_owner) VALUES ('org', 'bundle', '{}', 0)");
  run(
    "INSERT INTO app (org_id, id, name, workspace_id, bundle_id, runtime) VALUES ('org', 'installed', 'Mudanza', 'ws-reader', 'bundle', 'container')",
  );
  const snapshot = { title: "Plan", messages: [{ role: "user", text: "Hola" }] };
  const spec = { version: 1, kind: "checklist", title: "Mudanza" };
  const share = (id: string, kind: string, payload: object) =>
    run(
      `INSERT INTO recipient_grant (org_id, id, kind, owner_id, recipient_id, recipient_email, payload, created_at)
       VALUES ('org', ?, ?, 'owner', 'reader', 'reader@example.test', ?, 1)`,
      id,
      kind,
      JSON.stringify(payload),
    );
  const chatShare = "00000000-0000-4000-8000-000000000001";
  const blueprintShare = "00000000-0000-4000-8000-000000000002";
  share(chatShare, "chat_share", snapshot);
  share(blueprintShare, "blueprint_share", spec);
  run(
    `INSERT INTO blueprint_install (org_id, recipient_id, request_id, share_id, workspace_id, app_id, spec, installed_at)
     VALUES ('org', 'reader', 'request', ?, 'ws-reader', 'installed', ?, 1)`,
    blueprintShare,
    JSON.stringify(spec),
  );
  return { db, file, chatShare, blueprintShare, snapshot, spec };
}

async function assertUpgraded(
  t: TestContext,
  { db, file, chatShare, blueprintShare, snapshot, spec }: ReturnType<typeof legacyShares>,
) {
  db.close();
  const store = new Store(file);
  t.after(() => store.close());
  using after = new DatabaseSync(file);
  assert.deepEqual(after.prepare("PRAGMA foreign_key_check").all(), []);
  assert.deepEqual(
    after
      .prepare("SELECT id, requirements FROM recipient_grant ORDER BY id")
      .all()
      .map((row) => ({ ...row })),
    [
      { id: chatShare, requirements: "[]" },
      { id: blueprintShare, requirements: "[]" },
    ],
  );
  assert.equal(after.prepare("SELECT share_id FROM blueprint_install").get()?.share_id, blueprintShare);
  const reader = { orgId: "org", id: "reader" } as Identity;
  assert.deepEqual(store.chatShares.grants.read(reader, chatShare), { status: "ready", payload: snapshot });
  assert.deepEqual(store.blueprints.grants.read(reader, blueprintShare), { status: "ready", payload: spec });
}

test("upgrading gives existing snapshots an empty requirement set and keeps installed Blueprints", async (t) => {
  await assertUpgraded(t, legacyShares(t));
});
