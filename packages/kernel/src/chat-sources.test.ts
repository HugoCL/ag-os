import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createChatSources, parseSourceIds, sourcePolicy } from "./chat-sources.ts";
import { readConnector } from "./mcp-read.ts";
import { parseSourceSelection } from "./source-rows.ts";
import { Store } from "./store.ts";

test("source selections only accept up to two distinct IDs; policy requires exact HTTPS endpoints", (t) => {
  const dir = mkdtempSync(join(homedir(), ".agos-mcp-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "sources.json");
  assert.deepEqual(parseSourceIds(["north", "south"]), ["north", "south"]);
  for (const invalid of [
    ["north", "north"],
    ["north", "south", "extra"],
    ["https://remote.example"],
    [{ method: "write" }],
  ]) {
    assert.equal(parseSourceIds(invalid), undefined);
  }
  for (const endpoint of [
    "http://remote.example",
    "https://user:token@remote.example",
    "https://remote.example/mcp?x=1",
  ]) {
    writeFileSync(
      path,
      JSON.stringify([
        {
          id: "north",
          label: "Norte",
          endpoint,
          method: "lookup",
          credentialEnv: "AGOS_MCP_CREDENTIAL_TEST",
          grants: [],
        },
      ]),
    );
    assert.throws(() => sourcePolicy({ AGOS_MCP_POLICY_FILE: path }), /^Error: AGOS_MCP_POLICY_FILE/);
  }
});

test("configured reads require both grants and an active selection; provenance survives cancellation, retry and restart", async (t) => {
  const dir = mkdtempSync(join(homedir(), ".agos-mcp-test-"));
  const file = join(dir, "control.sqlite");
  const path = join(dir, "sources.json");
  let store = new Store(file);
  t.after(async () => {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const org = store.createOrg();
  const issuer = "https://issuer.example";
  const identity = (scope: typeof org, subject: string) => {
    const token = store.identity.signIn(
      scope,
      issuer,
      subject,
      `${subject}@example.test`,
      "member",
      Date.now() + 60_000,
    );
    const user = store.identity.authenticate(scope, issuer, "session", token);
    assert.ok(user);
    return user;
  };
  const owner = identity(org, "owner");
  const neighbor = identity(org, "neighbor");
  const foreign = identity(store.createOrg(), "owner");
  const workspace = store.createWorkspace(owner, "Inventario");
  const otherWorkspace = store.createWorkspace(owner, "Sin fuentes");
  const grant = { orgId: org, workspaceId: workspace.id, userId: owner.id };
  const north = {
    id: "north",
    label: "Norte",
    endpoint: "https://north.example/mcp",
    method: "read_inventory",
    credentialEnv: "AGOS_MCP_CREDENTIAL_TEST",
    grants: [grant],
  };
  const south = { ...north, id: "south", label: "Sur", endpoint: "https://south.example/mcp" };
  const extra = { ...north, id: "extra", label: "Oeste" };
  const denied = { ...north, id: "denied", label: "Privada", grants: [] };
  const policy = (disableSouth = false) =>
    writeFileSync(path, JSON.stringify([north, { ...south, disabled: disableSouth }, extra, denied]));
  policy();
  let calls = 0;
  let revokeWhileReading = false;
  const config = sourcePolicy({ AGOS_MCP_POLICY_FILE: path, AGOS_MCP_CREDENTIAL_TEST: "fixture-secret" });
  let sources = createChatSources(store.chats, config, async ({ allowed, endpoint, method, query }) => {
    assert.ok(allowed());
    assert.equal(query, "¿Cuántas cajas?");
    assert.equal(method, "read_inventory");
    calls++;
    if (revokeWhileReading && endpoint === south.endpoint) policy(true);
    return { excerpt: endpoint === north.endpoint ? "18 cajas" : "25 cajas" };
  });
  assert.deepEqual(sources.list(owner, workspace.id), [
    { id: "north", label: "Norte" },
    { id: "south", label: "Sur" },
    { id: "extra", label: "Oeste" },
  ]);
  for (const [user, id] of [
    [neighbor, workspace.id],
    [foreign, workspace.id],
    [owner, otherWorkspace.id],
  ] as const) {
    assert.deepEqual(sources.list(user, id), []);
  }
  const chat = store.chats.createChat(owner, { workspaceId: workspace.id });
  assert.ok(chat);
  const prompt = "¿Cuántas cajas?";
  const turn = store.chats.beginTurn(owner, chat.id, "request", prompt, ["north", "south"]);
  assert.equal(turn.status, "started");
  const signal = new AbortController();
  const read = (ids: string[], user = owner) =>
    sources.readTurn(user, chat, turn.turn.id, ids, prompt, signal.signal, () => true);
  assert.deepEqual(await read(["denied", "guess"]), [
    { error: "Fuente no disponible." },
    { error: "Fuente no disponible." },
  ]);
  assert.deepEqual(await read(["extra"]), [{ error: "Oeste: Fuente no disponible." }]);
  assert.deepEqual(await read(["north"], neighbor), [{ error: "Fuente no disponible." }]);
  assert.equal(calls, 0);
  const results = await read(["north", "south"]);
  assert.equal(calls, 2);
  assert.deepEqual(
    results.map((item) => ("excerpt" in item ? item.excerpt : "")),
    ["18 cajas", "25 cajas"],
  );
  assert.equal(store.chats.getChatSummary(owner, chat.id)?.externallySourced, true, "marked before returning results");
  assert.equal(store.chats.sourceReferences(neighbor, chat.id).length, 0);
  const [first, second] = results;
  assert.ok(first && "reference" in first && second && "reference" in second);
  assert.equal(store.chats.sourceExcerpt(foreign, first.reference.id), undefined);
  assert.equal(store.chats.sourceExcerpt(owner, first.reference.id)?.excerpt, "18 cajas");
  signal.abort();
  store.chats.finishTurn(org, chat.id, turn.turn.id, "cancelled", null);
  assert.equal(store.chats.beginTurn(owner, chat.id, "request", prompt).status, "duplicate");
  const retry = store.chats.beginTurn(owner, chat.id, "retry", prompt, ["north", "south"]);
  assert.equal(retry.status, "started");
  revokeWhileReading = true;
  const redo = (id: string) =>
    sources.readTurn(owner, chat, id, ["north", "south"], prompt, new AbortController().signal, () => true);
  assert.deepEqual((await redo(retry.turn.id))[1], { error: "Sur: Fuente no disponible." });
  assert.equal(calls, 4);
  store.chats.finishTurn(org, chat.id, retry.turn.id, "completed", null);
  const lost = store.chats.beginTurn(owner, chat.id, "lost", prompt, ["north", "south"]);
  assert.equal(lost.status, "started");
  assert.deepEqual((await redo(lost.turn.id))[1], { error: "Sur: Fuente no disponible." });
  assert.equal(calls, 5, "a disabled source is not called");
  const southRecord = store.chats.sourceExcerpt(owner, second.reference.id);
  assert.ok(southRecord);
  assert.equal(sources.authorizeReferences(owner, workspace.id)(southRecord), false);
  await store.close();
  store = new Store(file);
  sources = createChatSources(store.chats, config);
  store.chats.recover();
  assert.equal(store.chats.getChat(owner, chat.id)?.turns[2]?.state, "interrupted");
  assert.equal(store.chats.getChatSummary(owner, chat.id)?.externallySourced, true);
  assert.equal(store.chats.sourceExcerpt(owner, first.reference.id)?.excerpt, "18 cajas");
  assert.deepEqual(sources.list(owner, workspace.id), [
    { id: "north", label: "Norte" },
    { id: "extra", label: "Oeste" },
  ]);
  assert.equal(store.chats.deleteChat(owner, chat.id), "deleted");
  assert.equal(store.chats.sourceExcerpt(owner, first.reference.id), undefined);
});

test("MCP transport only calls the configured read and bounds or rejects bad remote data", async (t) => {
  const endpoint = "https://approved.example/mcp";
  const credential = "fixture-secret";
  const posted: unknown[] = [];
  let result: unknown = { content: [{ type: "text", text: "18 cajas" }] };
  let redirect = false;
  let block = false;
  const atTool = Promise.withResolvers<void>();
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, endpoint);
    assert.equal(init.redirect, "error");
    assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${credential}`);
    assert.equal(init.method, "POST");
    const input = JSON.parse(String(init.body));
    if (redirect) throw new Error("redirect not followed");
    if (input.method === "initialize") {
      return Response.json({
        jsonrpc: "2.0",
        id: input.id,
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "fixture", version: "1" },
        },
      });
    }
    if (input.method === "notifications/initialized") return new Response(null, { status: 202 });
    assert.equal(input.method, "tools/call");
    posted.push(input.params);
    if (block) {
      atTool.resolve();
      return new Promise((_resolve, reject) => {
        const signal = init.signal;
        assert.ok(signal);
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
    return Response.json({ jsonrpc: "2.0", id: input.id, result });
  });
  const controller = new AbortController();
  const read = () =>
    readConnector({
      endpoint,
      credential,
      method: "read_inventory",
      query: "cajas",
      signal: controller.signal,
      allowed: () => true,
    });
  assert.equal((await read()).excerpt, "18 cajas");
  assert.deepEqual(posted, [{ name: "read_inventory", arguments: { query: "cajas" } }]);
  const structured = {
    content: [{ type: "text", text: "18 cajas" }],
    structuredContent: { rows: ["  Caja 1  ", "Caja 2"], metadata: credential },
  };
  result = structured;
  assert.deepEqual(await read(), { excerpt: "18 cajas", rows: ["  Caja 1  ", "Caja 2"] });
  for (const rows of [[credential], [""], ["a".repeat(121)], ["a\n"], Array(101).fill("Caja")]) {
    structured.structuredContent.rows = rows;
    assert.deepEqual(await read(), { excerpt: "18 cajas" });
  }
  for (result of [
    { isError: true, content: [{ type: "text", text: "remote error" }] },
    { content: [{ type: "text", text: credential }] },
    { content: [{ type: "text", text: "a".repeat(5_000) }] },
    { content: [{ type: "text", text: "a".repeat(35_000) }] },
    { content: [{ type: "resource_link", uri: "https://other.example", name: "link" }] },
  ])
    await assert.rejects(read());
  redirect = true;
  await assert.rejects(read());
  redirect = false;
  block = true;
  const pending = read();
  const rejected = assert.rejects(pending);
  await atTool.promise;
  controller.abort();
  await rejected;
});

test("only selected rows from the owner's completed cited result seed a permanently private app", async (t) => {
  const dir = mkdtempSync(join(homedir(), ".agos-source-draft-test-"));
  const file = join(dir, "control.sqlite");
  const policyFile = join(dir, "sources.json");
  let store = new Store(file);
  t.after(async () => {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const org = store.createOrg();
  const issuer = "https://issuer.example";
  const signIn = (subject: string) => {
    const session = store.identity.signIn(
      org,
      issuer,
      subject,
      `${subject}@example.test`,
      "member",
      Date.now() + 60_000,
    );
    const user = store.identity.authenticate(org, issuer, "session", session);
    assert.ok(user);
    return user;
  };
  const owner = signIn("owner");
  const neighbor = signIn("neighbor");
  const chat = store.chats.createChat(owner, {});
  assert.ok(chat);
  const otherChat = store.chats.createChat(owner, { workspaceId: chat.workspaceId });
  assert.ok(otherChat);
  const connector = {
    id: "inventory",
    label: "Inventario",
    endpoint: "https://inventory.example/mcp",
    method: "lookup",
    credentialEnv: "AGOS_MCP_CREDENTIAL_TEST",
    grants: [{ orgId: org, workspaceId: chat.workspaceId, userId: owner.id }],
  };
  const grant = (disabled = false) => writeFileSync(policyFile, JSON.stringify([{ ...connector, disabled }]));
  grant();
  const policy = sourcePolicy({ AGOS_MCP_POLICY_FILE: policyFile, AGOS_MCP_CREDENTIAL_TEST: "fixture-token" });
  const rows = Array.from({ length: 100 }, (_, i) => `Caja de prueba ${i}`);
  let sources = createChatSources(store.chats, policy, async () => ({ excerpt: "Inventario", rows }));
  const turn = store.chats.beginTurn(owner, chat.id, "inventory-request", "Consulta", ["inventory"]);
  assert.equal(turn.status, "started");
  const [read] = await sources.readTurn(
    owner,
    chat,
    turn.turn.id,
    ["inventory"],
    "Consulta",
    new AbortController().signal,
    () => true,
  );
  assert.ok(read && "reference" in read);
  assert.deepEqual(Object.keys(read).sort(), ["excerpt", "reference"]);
  const resultId = read.reference.id;
  const input = { resultId, rowIds: [99, 1] };
  const selection = parseSourceSelection(input);
  assert.ok(selection);
  const create = (selected = selection, user = owner, chatId = chat.id) =>
    store.appDrafts.createFromSource(user, chatId, selected, sources.resolveSelection);
  assert.equal(create(), undefined, "a streaming turn is not eligible");
  assert.ok(store.chats.finishTurn(org, chat.id, turn.turn.id, "completed", "Inventario disponible."));
  const record = store.chats.sourceExcerpt(owner, resultId);
  assert.ok(record);
  for (const badRows of [[], [1, 1], [-1], [100], [1.5], ["1"], Array(101).fill(1)]) {
    assert.equal(parseSourceSelection({ resultId, rowIds: badRows }), undefined);
  }
  assert.equal(parseSourceSelection({ ...input, rows: ["Inventada"] }), undefined);
  assert.equal(create({ ...selection, resultId: "00000000-0000-0000-0000-000000000000" }), undefined);
  assert.equal(create(selection, neighbor), undefined);
  assert.equal(create(selection, owner, otherChat.id), undefined);
  assert.deepEqual(store.appDrafts.list(owner, chat.id, sources.resolveSelection), []);
  const draft = create();
  assert.ok(draft);
  assert.deepEqual(draft.spec.items, [rows[1], rows[99]]);
  assert.deepEqual(store.appDrafts.apps(owner), []);
  grant(true);
  assert.equal(create(), undefined);
  assert.equal(store.appDrafts.confirm(owner, draft.id, sources.resolveSelection), "source_unavailable");
  assert.deepEqual(store.appDrafts.list(owner, chat.id, sources.resolveSelection)[0]?.spec.items, []);
  using db = new DatabaseSync(file, { readOnly: true });
  for (const table of ["bundle", "resource", "kv_entry", "app"]) {
    assert.equal(db.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count, 0);
  }

  grant();
  await store.close();
  store = new Store(file);
  sources = createChatSources(store.chats, policy);
  assert.deepEqual(store.appDrafts.list(owner, chat.id, sources.resolveSelection)[0], draft);
  assert.equal(store.appDrafts.confirm(neighbor, draft.id, sources.resolveSelection), "not_found");
  {
    using fault = new DatabaseSync(file);
    fault.exec(`CREATE TRIGGER reject_seed BEFORE INSERT ON kv_entry BEGIN SELECT RAISE(ABORT, 'fixture retry'); END`);
    assert.throws(() => store.appDrafts.confirm(owner, draft.id, sources.resolveSelection), /fixture retry/);
    assert.deepEqual(store.appDrafts.apps(owner), []);
    assert.equal(db.prepare("SELECT count(*) AS count FROM bundle").get()?.count, 0);
    fault.exec("DROP TRIGGER reject_seed");
  }
  const confirmed = store.appDrafts.confirm(owner, draft.id, sources.resolveSelection);
  assert.ok(typeof confirmed === "object");
  const { appId } = confirmed;
  const saved = db.prepare("SELECT value FROM kv_entry WHERE key = 'items'").get();
  assert.deepEqual(
    JSON.parse(saved?.value as string),
    [rows[1], rows[99]].map((text) => ({ text, done: false })),
  );
  const contents = db.prepare("SELECT bytes FROM blob").get()?.bytes;
  assert.doesNotMatch(Buffer.from(contents as Uint8Array).toString(), /Caja de prueba|Inventario/);
  assert.deepEqual(
    db
      .prepare("SELECT binding, methods FROM capability_grant")
      .all()
      .map((row) => ({ ...row })),
    [{ binding: "ITEMS", methods: '["get","put"]' }],
  );
  assert.equal(store.chats.deleteChat(owner, chat.id), "deleted");
  grant(true);
  await store.close();
  store = new Store(file);
  sources = createChatSources(store.chats, policy);
  assert.equal(store.chats.sourceExcerpt(owner, resultId), undefined);
  assert.deepEqual(store.appDrafts.confirm(owner, draft.id, sources.resolveSelection), confirmed);
  assert.deepEqual(db.prepare("SELECT value FROM kv_entry WHERE key = 'items'").all(), [saved]);
  const provenance = db.prepare("SELECT source_seed FROM app_draft WHERE app_id = ?").get(appId);
  assert.deepEqual(JSON.parse(provenance?.source_seed as string), {
    ...selection,
    sourceId: "inventory",
    sourceKey: record.sourceKey,
    turnId: turn.turn.id,
  });
  assert.deepEqual(store.appDrafts.apps(owner), [{ id: appId, name: draft.spec.title, private: true }]);
  assert.deepEqual(store.blueprints.preview(owner, draft.id), { status: "not_found" });
  assert.deepEqual(store.blueprints.preview(owner, appId), { status: "private" });
  assert.deepEqual(store.blueprints.issue(owner, appId, "neighbor@example.test", "a".repeat(64)), {
    status: "private",
  });
  assert.equal(store.appDrafts.app(neighbor, appId), undefined);
  assert.throws(
    () => store.appAccess.publish(org, new Map([["https://inventario.apps.localhost", appId]])),
    /app privada/,
  );
});
