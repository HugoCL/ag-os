import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createChatSources, parseSourceIds, sourcePolicy } from "./chat-sources.ts";
import { readConnector } from "./mcp-read.ts";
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
    return endpoint === north.endpoint ? "18 cajas" : "25 cajas";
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
  assert.equal(await read(), "18 cajas");
  assert.deepEqual(posted, [{ name: "read_inventory", arguments: { query: "cajas" } }]);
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
