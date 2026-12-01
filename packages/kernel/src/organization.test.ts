import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { agentProfiles, modelConfig } from "@ag-os/agent";
import type { IdentityApi, JsonValue, ProcessApi, RuntimeDriver, StoreApi } from "@ag-os/protocol";
import { GuestMethodNotFound } from "@ag-os/protocol";
import { newWebSocketRpcSession } from "capnweb";
import WebSocket from "ws";
import { AppDrafts } from "./app-drafts.ts";
import { key, sourcePolicy } from "./chat-sources.ts";
import { ChatStore } from "./chat-store.ts";
import { MAX_OUTPUT_BYTES } from "./flows.ts";
import { identityConfig } from "./oidc.ts";
import { policyBounds } from "./policy.ts";
import { startOrganization } from "./server.ts";
import { adminEmail, type BadClaim, clientId, clientSecret, startIssuer } from "./test-issuer.ts";
import {
  draftOnlyWithInvalidSurfacePrompt,
  draftWithInvalidSurfacePrompt,
  flowPrompt,
  inputFlowPrompt,
  invalidSurfaceOnlyPrompt,
  startModelFixture,
  surfaceOnlyPrompt,
} from "./test-model.ts";

const live = process.env.AGOS_OIDC_LIVE === "1";
const adminLive = live && process.env.AGOS_ADMIN_LIVE === "1";
const exec = promisify(execFile);
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
type OrganizationApi = StoreApi & ProcessApi & IdentityApi;
type Api = ReturnType<typeof newWebSocketRpcSession<OrganizationApi>>;

const driver: RuntimeDriver = {
  runtime: "container",
  async spawn(spec, calls) {
    const { promise, resolve } = Promise.withResolvers<"stopped">();
    // Like the guest shim, the fake guest calls under the invocation that it is running.
    const current = new AsyncLocalStorage<string>();
    let checklist: Record<string, (...args: JsonValue[]) => Promise<JsonValue>> | undefined;
    if (["checklist-app.js", "composed-app.js"].includes(spec.bundle.entry)) {
      const bytes = spec.bundle.files.get(spec.bundle.entry);
      assert.ok(bytes);
      const { default: App } = await import(`data:text/javascript;base64,${Buffer.from(bytes).toString("base64")}`);
      const call = async (binding: string, method: string, args: JsonValue[]) => {
        const result = await calls.call(current.getStore() as string, binding, method, args);
        if (result.status !== "done") throw new Error("Unexpected guest refusal");
        return result.value;
      };
      checklist = new App(
        Object.fromEntries(
          spec.bindings.map((binding) => [
            binding,
            {
              get: (...args: JsonValue[]) => call(binding, "get", args),
              put: (...args: JsonValue[]) => call(binding, "put", args),
            },
          ]),
        ),
      );
    }
    return {
      exited: promise,
      invoke: (invocation, method, args) =>
        current.run(invocation, async () => {
          // None of these Apps has an `init`, and the guest shim answers a missing method with this error.
          if (method === "init") throw new GuestMethodNotFound();
          if (method === "bindings") return spec.bindings.length;
          if (checklist) {
            const invoke = checklist[method];
            assert.ok(invoke);
            return invoke.apply(checklist, args);
          }
          const result = await calls.call(invocation, "NOTES", method, args);
          if (result.status === "error") throw new Error(result.message);
          return result.status === "pending" ? { pending: result.actionId } : result.value;
        }),
      stop: async () => resolve("stopped"),
    };
  },
  async shutdown() {},
};

const inventory = {
  id: "inventory",
  label: "Inventario",
  endpoint: "https://inventory.example/mcp",
  method: "lookup",
  credentialEnv: "AGOS_MCP_CREDENTIAL_TEST",
};

async function inventoryMcp(t: TestContext, dir: string, result?: (query: unknown) => object) {
  const { makeCerts }: { makeCerts(dir: string, hosts: string[]): Buffer } = await import(
    new URL("./tls-proxy.mjs", import.meta.url).href
  );
  const ca = makeCerts(dir, ["localhost"]);
  const certificates = getCACertificates("default");
  setDefaultCACertificates([...certificates, ca]);
  t.after(() => setDefaultCACertificates(certificates));
  const server = createHttpsServer(
    { key: readFileSync(join(dir, "site-key.pem")), cert: readFileSync(join(dir, "site.pem")) },
    async (request, response) => {
      if (request.method !== "POST" || request.url !== "/mcp") return response.writeHead(404).end();
      if (request.headers.authorization !== "Bearer fixture-token") return response.writeHead(401).end();
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString());
      if (method === "notifications/initialized") return response.writeHead(202).end();
      const send = (result: object) =>
        response
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id, result }));
      if (method === "initialize") {
        return send({
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "fixture", version: "1" },
        });
      }
      if (method === "tools/call" && params?.name === inventory.method) {
        return send(
          result?.(params.arguments?.query) ?? {
            content: [{ type: "text", text: "18 cajas en el norte y 25 cajas en el sur." }],
          },
        );
      }
      return response.writeHead(400).end();
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "localhost", resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))));
  return {
    endpoint: `https://localhost:${(server.address() as AddressInfo).port}/mcp`,
    caFile: join(dir, "ca.pem"),
  };
}

function markSourced(db: DatabaseSync, chatId: string) {
  db.prepare(
    `INSERT INTO data_requirement
       (org_id, subject_kind, subject_id, kind, source_id, source_key, credential_ref, label, recorded_at)
     SELECT org_id, 'chat', id, 'mcp_source', 'inventory', ?, 'AGOS_MCP_CREDENTIAL_TEST', 'Inventario', 0
     FROM chat WHERE id = ?`,
  ).run(key({ ...inventory, grants: [] }), chatId);
}

async function kernel(
  t: TestContext,
  issuer: string,
  ttl = 3600,
  publicOrigin?: string,
  modelEndpoint?: string,
  shellAssets?: URL,
  mcp?: { policyFile: string; caFile: string },
  overrides: Record<string, string> = {},
) {
  const dir = mkdtempSync(join(homedir(), ".agos-oidc-test-"));
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const origin = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    AGOS_DEV_OIDC_HTTP: "1",
    AGOS_PORT: String(port),
    AGOS_STATE_DIR: dir,
    AGOS_OIDC_ISSUER: issuer,
    AGOS_OIDC_CLIENT_ID: clientId,
    AGOS_OIDC_CLIENT_SECRET: clientSecret,
    AGOS_OIDC_REDIRECT_URI: `${publicOrigin ?? origin}/auth/callback`,
    AGOS_FIRST_ADMINS: adminEmail.toUpperCase(),
    AGOS_ALLOWED_ORIGINS: publicOrigin ?? origin,
    AGOS_SESSION_TTL_SECONDS: String(ttl),
    AGOS_MAX_PROCESS_MEMORY_BYTES: "134217728",
    AGOS_MAX_WORKSPACE_PROCESSES: "2",
    AGOS_MIN_AUDIT_RETENTION_DAYS: "10",
    ...(modelEndpoint
      ? {
          AGOS_MODEL_ENDPOINT: modelEndpoint,
          AGOS_MODEL_NAME: "test-model",
          AGOS_MODEL_API_KEY: undefined,
          AGOS_MODEL_TOOLS: "display-ui,app-draft",
        }
      : {}),
    ...(mcp
      ? {
          AGOS_MCP_POLICY_FILE: mcp.policyFile,
          AGOS_MCP_CREDENTIAL_TEST: "fixture-token",
          NODE_EXTRA_CA_CERTS: mcp.caFile,
        }
      : {}),
    ...overrides,
  };
  let close: (() => Promise<void>) | undefined;
  const sockets: WebSocket[] = [];
  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    try {
      await close?.();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  async function startInProcess(endpoint = modelEndpoint, allowExternalSourceModel = false) {
    close = (
      await startOrganization({
        dir,
        port,
        identity: identityConfig(env),
        model: endpoint ? modelConfig({ ...env, AGOS_MODEL_ENDPOINT: endpoint }) : undefined,
        allowExternalSourceModel,
        shellAssets,
        sources: sourcePolicy(env),
        storeOptions: { bounds: policyBounds(env), agentProfiles: agentProfiles(env) },
        drivers: { container: () => driver },
      })
    ).close;
  }
  if (live) {
    const child = spawn(process.execPath, [new URL("./main.ts", import.meta.url).pathname], {
      env,
      stdio: ["ignore", "pipe", "inherit"],
    });
    const exited = once(child, "exit");
    close = async () => {
      child.kill("SIGTERM");
      await exited;
    };
    const first = await Promise.race([once(child.stdout, "data"), exited.then(() => [])]);
    assert.match(String(first[0]), /Kernel en ws:/);
  } else {
    await startInProcess();
  }
  async function restart(endpoint?: string, allowExternalSourceModel?: boolean) {
    await close?.();
    await startInProcess(endpoint, allowExternalSourceModel);
  }
  const request = (path: string, init?: RequestInit) => fetch(new URL(path, origin), { ...init, redirect: "manual" });
  async function begin(email: string, path = "/auth/login") {
    const login = await request(path);
    assert.equal(login.status, 303);
    const authorization = new URL(login.headers.get("location") ?? "");
    assert.equal(authorization.origin, issuer);
    authorization.searchParams.set("test_email", email);
    const authorized = await fetch(authorization, { redirect: "manual" });
    assert.equal(authorized.status, 303);
    return {
      callback: new URL(authorized.headers.get("location") ?? ""),
      attempt: login.headers.getSetCookie()[0]?.split(";")[0] ?? "",
    };
  }
  async function signIn(email: string) {
    const { callback, attempt } = await begin(email);
    const result = await request(callback.href, { headers: { cookie: attempt } });
    assert.equal(result.status, 200);
    assert.equal(await result.text(), "Sesión iniciada.");
    const header = result.headers.getSetCookie().find((value) => value.startsWith("agos_session=")) ?? "";
    assert.ok(header.includes("; HttpOnly;") && header.includes("; SameSite=Lax;"));
    assert.ok(header.includes(`; Max-Age=${ttl}`));
    return header.split(";")[0] ?? "";
  }
  async function rpc(credential: { cookie: string; origin?: string } | { token: string }): Promise<Api> {
    const headers =
      "cookie" in credential
        ? { cookie: credential.cookie, origin: credential.origin ?? origin }
        : { authorization: `Bearer ${credential.token}` };
    const socket = new WebSocket(`${origin.replace("http:", "ws:")}/rpc`, { headers });
    sockets.push(socket);
    await once(socket, "open");
    return newWebSocketRpcSession<OrganizationApi>(socket as unknown as globalThis.WebSocket);
  }
  return { request, begin, signIn, rpc, restart, origin, db: join(dir, "control.sqlite") };
}

test("a chat share grants one named user an immutable snapshot and can be revoked", async (t) => {
  const issuer = await startIssuer();
  t.after(issuer.close);
  const model = await startModelFixture();
  t.after(model.close);
  const app = await kernel(t, issuer.issuer, 3600, undefined, model.endpoint);
  const foreign = await kernel(t, issuer.issuer, 3600, undefined, model.endpoint);
  const owner = await app.signIn("owner@example.test");
  const recipientEmail = "recipient@οσ-test.test";
  const recipient = await app.signIn(recipientEmail);
  const otherLocalPart = await app.signIn("Recipient@οσ-test.test");
  const differentIdnaDomain = await app.signIn("recipient@ος-test.test");
  const uninvited = await app.signIn("stranger@example.test");
  const otherOrg = await foreign.signIn(recipientEmail);
  await foreign.signIn("foreign-only@example.test");
  const createChat = async () => {
    const response = await app.request("/shell/api/chats", {
      method: "POST",
      headers: { cookie: owner, origin: app.origin, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Un chat privado" }),
    });
    assert.equal(response.status, 201);
    return `/shell/api/chats/${((await response.json()) as { chat: { id: string } }).chat.id}`;
  };
  const turn = async (chat: string, prompt: string) => {
    const response = await app.request(`${chat}/messages`, {
      method: "POST",
      headers: { cookie: owner, origin: app.origin, "Content-Type": "application/json" },
      body: JSON.stringify({ requestId: prompt, prompt }),
    });
    assert.equal(response.status, 200);
    await response.text();
  };
  const chat = await createChat();
  const previewPath = `${chat}/share`;
  const get = (path: string, cookie: string) => app.request(path, { headers: { cookie } });
  const preview = async (path: string) => {
    const result = await get(path, owner);
    assert.equal(result.status, 200);
    return (await result.json()) as { version: string; snapshot: { title: string; messages: unknown[] } };
  };
  const issue = (path: string, version: string, email = recipientEmail, origin = app.origin) =>
    app.request(path, {
      method: "POST",
      headers: { cookie: owner, origin, "Content-Type": "application/json" },
      body: JSON.stringify({ email, version }),
    });
  assert.equal((await get(previewPath, owner)).status, 409);
  assert.equal((await get(previewPath, uninvited)).status, 404);
  await turn(chat, "La primera pregunta");
  const stale = await preview(previewPath);
  await turn(chat, "La segunda pregunta");
  assert.equal((await issue(previewPath, stale.version)).status, 409);
  const current = await preview(previewPath);
  assert.equal(current.snapshot.messages.length, 4);
  assert.equal((await issue(previewPath, current.version, "foreign-only@example.test")).status, 404);
  assert.equal((await issue(previewPath, current.version, recipientEmail, "https://foreign.test")).status, 403);
  assert.equal((await issue(previewPath, current.version, "RECIPIENT@xn---test-qce2a.test")).status, 404);
  assert.equal((await issue(previewPath, current.version, "recipient@ΟΣ-TEST.test/path")).status, 404);
  const grant = await issue(previewPath, current.version, " recipient@ΟΣ-TEST.test ");
  assert.equal(grant.status, 201);
  const { id } = (await grant.json()) as { id: string };
  const share = `/shell/api/shared-chats/${id}`;
  const recipientPage = `/shell/shared-chats/${id}`;
  const login = await app.begin(recipientEmail, `/auth/shell/login?next=${recipientPage}`);
  assert.equal((await get(login.callback.href, login.attempt)).headers.get("location"), recipientPage);
  assert.equal((await app.request(share)).status, 401);
  assert.equal((await get(share, owner)).status, 404);
  assert.equal((await get(share, uninvited)).status, 404);
  assert.equal((await get(share, otherLocalPart)).status, 404);
  assert.equal((await get(share, differentIdnaDomain)).status, 404);
  assert.equal((await foreign.request(share, { headers: { cookie: otherOrg } })).status, 404);
  assert.equal((await get(chat, recipient)).status, 404);
  assert.equal((await get(share.replace(id, "a".repeat(36)), recipient)).status, 404);
  assert.deepEqual(await (await get("/shell/api/share-grants", uninvited)).json(), { grants: [] });
  const ownerGrants = (await (await get("/shell/api/share-grants", owner)).json()) as {
    grants: { createdAt: number }[];
  };
  const createdAt = ownerGrants.grants[0]?.createdAt;
  assert.equal(typeof createdAt, "number");
  assert.deepEqual(ownerGrants, {
    grants: [{ id, title: current.snapshot.title, recipientEmail, createdAt, revokedAt: null }],
  });
  const allowed = await get(share, recipient);
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await allowed.json(), current.snapshot);
  assert.deepEqual(Object.keys(current.snapshot).sort(), ["messages", "title"]);
  assert.deepEqual(Object.keys(current.snapshot.messages[0] as object).sort(), ["role", "text"]);
  await turn(chat, "Un mensaje que no se comparte");
  assert.deepEqual(await (await get(share, recipient)).json(), current.snapshot);
  const revoke = (cookie: string) => app.request(share, { method: "DELETE", headers: { cookie, origin: app.origin } });
  assert.equal((await revoke(recipient)).status, 404);
  assert.equal((await revoke(owner)).status, 204);
  const revoked = await get(share, recipient);
  assert.equal(revoked.status, 404);
  assert.equal(revoked.headers.get("cache-control"), "private, no-store");
  assert.equal((await revoke(owner)).status, 404);

  const sourced = await createChat();
  await turn(sourced, "Aún sin fuentes");
  const beforeSource = await preview(`${sourced}/share`);
  const db = new DatabaseSync(app.db);
  markSourced(db, sourced.split("/").at(-1) ?? "");
  const entries = db
    .prepare("SELECT kind, subject_id AS id, detail FROM audit_event WHERE kind LIKE 'chat_share.%' ORDER BY sequence")
    .all();
  db.close();
  assert.deepEqual(
    entries.map((entry) => ({ ...entry })),
    [
      { kind: "chat_share.create", id, detail: null },
      { kind: "chat_share.revoke", id, detail: null },
    ],
  );
  const afterSource = (await preview(`${sourced}/share`)) as typeof beforeSource & { sources: string[] };
  assert.deepEqual(afterSource.sources, ["Inventario"]);
  assert.equal((await issue(`${sourced}/share`, beforeSource.version)).status, 409, "a new source changes the preview");
  const unconfigured = await issue(`${sourced}/share`, afterSource.version);
  assert.equal(unconfigured.status, 403, "with no source policy no recipient can read the source");
  assert.deepEqual(await unconfigured.json(), { error: "Esta persona no puede leer todas las fuentes de este chat" });
});

test("a composition shares persisted state between a form and a table", async (t) => {
  const issuer = await startIssuer();
  t.after(issuer.close);
  const model = await startModelFixture();
  t.after(model.close);
  const app = await kernel(t, issuer.issuer, 3600, undefined, model.endpoint);
  const cookie = await app.signIn("ops-owner@example.test");
  const call = (path: string, body?: object) =>
    app.request(`/shell/api/${path}`, {
      method: body ? "POST" : "GET",
      headers: { cookie, origin: app.origin, "Content-Type": "application/json" },
      ...(body && { body: JSON.stringify(body) }),
    });
  const { chat } = (await (await call("chats", {})).json()) as { chat: { id: string } };
  const stream = await call(`chats/${chat.id}/messages`, {
    prompt: "Crea una app de incidencias",
    requestId: "ops-composition",
  });
  assert.match(await stream.text(), /"kind":"form"/);
  const { drafts } = (await (await call(`chats/${chat.id}`)).json()) as { drafts: { id: string }[] };
  assert.ok(drafts[0]);
  const { appId } = (await (await call(`drafts/${drafts[0].id}/confirm`, {})).json()) as { appId: string };
  const route = `compositions/${appId}`;
  assert.equal((await call(`${route}/add`, { collection: "unknown", text: "No debe guardarse" })).status, 400);
  assert.equal((await call(`${route}/add`, { collection: "incidents", text: "Inventario sin conciliar" })).status, 200);
  const view = (await (await call(route)).json()) as { state: object };
  assert.deepEqual(view.state, { incidents: [{ text: "Inventario sin conciliar", done: false }] });
});

test("a composition form saves one row with its text and select fields", async (t) => {
  const issuer = await startIssuer();
  t.after(issuer.close);
  const model = await startModelFixture();
  t.after(model.close);
  const app = await kernel(t, issuer.issuer, 3600, undefined, model.endpoint);
  const cookie = await app.signIn("ops-owner@example.test");
  const call = (path: string, body?: object) =>
    app.request(`/shell/api/${path}`, {
      method: body ? "POST" : "GET",
      headers: { cookie, origin: app.origin, "Content-Type": "application/json" },
      ...(body && { body: JSON.stringify(body) }),
    });
  const { chat } = (await (await call("chats", {})).json()) as { chat: { id: string } };
  const stream = await call(`chats/${chat.id}/messages`, {
    prompt: "Crea una app de incidencias con campos",
    requestId: "ops-fields",
  });
  await stream.text();
  const { drafts } = (await (await call(`chats/${chat.id}`)).json()) as { drafts: { id: string }[] };
  assert.ok(drafts[0], "the model can propose a form with text and select fields");
  const { appId } = (await (await call(`drafts/${drafts[0].id}/confirm`, {})).json()) as { appId: string };
  const route = `compositions/${appId}`;
  for (const values of [
    ["Caída", "API"],
    ["Caída", "API", "Crítico"],
    [" ", "API", "Alto"],
    ["Caída", "x".repeat(121), "Alto"],
  ]) {
    assert.equal((await call(`${route}/add`, { collection: "incidents", values })).status, 400);
  }
  assert.equal((await call(`${route}/add`, { collection: "incidents", text: "No debe guardarse" })).status, 400);
  assert.equal(
    (await call(`${route}/add`, { collection: "incidents", values: [" Caída ", "API", "Alto"] })).status,
    200,
  );
  const view = (await (await call(route)).json()) as { state: object };
  assert.deepEqual(view.state, { incidents: [{ values: ["Caída", "API", "Alto"] }] });
});

test("a composition moves only the addressed board row to a configured status and persists the change", async (t) => {
  const issuer = await startIssuer();
  t.after(issuer.close);
  const model = await startModelFixture();
  t.after(model.close);
  const app = await kernel(t, issuer.issuer, 3600, undefined, model.endpoint);
  const cookie = await app.signIn("ops-owner@example.test");
  const call = (path: string, body?: object) =>
    app.request(`/shell/api/${path}`, {
      method: body ? "POST" : "GET",
      headers: { cookie, origin: app.origin, "Content-Type": "application/json" },
      ...(body && { body: JSON.stringify(body) }),
    });
  const { chat } = (await (await call("chats", {})).json()) as { chat: { id: string } };
  await (
    await call(`chats/${chat.id}/messages`, {
      prompt: "Crea un tablero de triaje con campos",
      requestId: "ops-board",
    })
  ).text();
  const { drafts } = (await (await call(`chats/${chat.id}`)).json()) as { drafts: { id: string }[] };
  assert.ok(drafts[0]);
  const { appId } = (await (await call(`drafts/${drafts[0].id}/confirm`, {})).json()) as { appId: string };
  const route = `compositions/${appId}`;
  const collection = "incidents";
  const values = ["Caída", "API", "Alto", "Nuevo"];
  for (let i = 0; i < 2; i++) assert.equal((await call(`${route}/add`, { collection, values })).status, 200);
  const read = async () =>
    ((await (await call(route)).json()) as { state: { incidents: { id: string; values: string[] }[] } }).state
      .incidents;
  const [first, second] = await read();
  assert.ok(first?.id && second?.id);
  assert.notEqual(first.id, second.id);
  const move = { collection, id: second.id, status: "Resuelto" };
  for (const invalid of [
    { ...move, collection: "otra" },
    { ...move, id: "0" },
    { ...move, status: "Archivado" },
    { ...move, index: 0 },
  ]) {
    assert.equal((await call(`${route}/setStatus`, invalid)).status, 400);
  }
  assert.equal((await call(`${route}/setStatus`, move)).status, 200);
  assert.deepEqual(await read(), [first, { id: second.id, values: ["Caída", "API", "Alto", "Resuelto"] }]);
});

test("a sales dashboard refreshes only while its owner can read the bound source", async (t) => {
  const issuer = await startIssuer();
  t.after(issuer.close);
  const model = await startModelFixture();
  t.after(model.close);
  const dir = mkdtempSync(join(homedir(), ".agos-sales-policy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const policyFile = join(dir, "sources.json");
  let calls = 0;
  let revenue = 12345;
  const salesQuery = "Crea un dashboard de ventas solo para la región Norte";
  const { endpoint, caFile } = await inventoryMcp(t, dir, (query) => {
    calls++;
    return {
      content: [{ type: "text", text: "18 cajas en el norte y 25 cajas en el sur." }],
      structuredContent: {
        rows: [
          { month: "2026-01", region: query === salesQuery ? "Norte" : "Todas", revenue, target: 15000, orders: 30 },
        ],
      },
    };
  });
  writeFileSync(policyFile, "[]");
  const app = await kernel(t, issuer.issuer, 3600, undefined, model.endpoint, undefined, { policyFile, caFile });
  const owner = await app.signIn("sales-owner@example.test");
  const stranger = await app.signIn("sales-stranger@example.test");
  const call = (path: string, body?: object, cookie = owner) =>
    app.request(`/shell/api/${path}`, {
      method: body ? "POST" : "GET",
      headers: { cookie, origin: app.origin, "Content-Type": "application/json" },
      ...(body && { body: JSON.stringify(body) }),
    });
  const { chat } = (await (await call("chats", {})).json()) as { chat: { id: string; workspaceId: string } };
  const user = await (await app.rpc({ cookie: owner })).whoAmI();
  const sales = {
    ...inventory,
    endpoint,
    format: "sales-v1",
    grants: [{ orgId: user.orgId, workspaceId: chat.workspaceId, userId: user.id }],
  };
  const previousSource = { ...sales, id: "previous-inventory", format: undefined };
  writeFileSync(policyFile, JSON.stringify([sales, previousSource]));
  const earlier = await call(`chats/${chat.id}/messages`, {
    prompt: "¿Cuántas cajas hay?",
    sourceIds: [previousSource.id],
    requestId: "earlier-source",
  });
  assert.match(await earlier.text(), /"references":\[\{"id":"[^"]+","label":"Inventario"/);
  calls = 0;
  const stream = await call(`chats/${chat.id}/messages`, {
    prompt: salesQuery,
    sourceIds: [sales.id],
    requestId: "dashboard",
  });
  assert.match(await stream.text(), /"toolName":"proposeSourcedApp"/);
  const { drafts } = (await (await call(`chats/${chat.id}`)).json()) as { drafts: { id: string }[] };
  assert.ok(drafts[0]);
  const confirmed = await call(`drafts/${drafts[0].id}/confirm`, {});
  assert.equal(confirmed.status, 200);
  const { appId } = (await confirmed.json()) as { appId: string };
  const view = `compositions/${appId}`;
  assert.match(await (await call(view)).text(), /12345/);
  assert.equal(calls, 1);
  revenue = 24680;
  assert.equal((await call(`${view}/refresh`, {}, stranger)).status, 404);
  const refreshed = await (await call(`${view}/refresh`, {})).text();
  assert.match(refreshed, /24680/);
  assert.match(refreshed, /"region":"Norte"/);
  assert.equal(calls, 2);
  writeFileSync(policyFile, JSON.stringify([sales]));
  for (const response of [await call(view), await call(`${view}/refresh`, {})]) {
    assert.equal(response.status, 403);
    assert.doesNotMatch(await response.text(), /12345|24680/);
  }
  assert.equal(calls, 2, "revoking an earlier source prevents any MCP refresh");
  writeFileSync(policyFile, JSON.stringify([previousSource]));
  const denied = await call(`${view}/refresh`, {});
  assert.equal(denied.status, 403);
  assert.doesNotMatch(await denied.text(), /12345|24680/);
  assert.equal(calls, 2, "revoking the directly bound source also prevents refresh");

  writeFileSync(policyFile, JSON.stringify([sales, previousSource]));
  const newDraft = await call(`chats/${chat.id}/messages`, {
    prompt: salesQuery,
    sourceIds: [sales.id],
    requestId: "dashboard-to-delete",
  });
  assert.match(await newDraft.text(), /"toolName":"proposeSourcedApp"/);
  const { drafts: pending } = (await (await call(`chats/${chat.id}`)).json()) as { drafts: { id: string }[] };
  assert.ok(pending[0]);
  const deleted = await app.request(`/shell/api/chats/${chat.id}`, {
    method: "DELETE",
    headers: { cookie: owner, origin: app.origin },
  });
  assert.equal(deleted.status, 204);
  assert.equal((await call(`drafts/${pending[0].id}/confirm`, {})).status, 404);
  assert.match(await (await call(view)).text(), /24680/, "chat deletion leaves the confirmed app intact");
});

test("a sourced chat share opens only while the recipient can read every source the chat read", async (t) => {
  const issuer = await startIssuer();
  t.after(issuer.close);
  const model = await startModelFixture();
  t.after(model.close);
  const policyDir = mkdtempSync(join(homedir(), ".agos-share-policy-"));
  t.after(() => rmSync(policyDir, { recursive: true, force: true }));
  const policyFile = join(policyDir, "sources.json");
  const { endpoint, caFile } = await inventoryMcp(t, policyDir);
  writeFileSync(policyFile, "[]");
  const app = await kernel(t, issuer.issuer, 3600, undefined, model.endpoint, undefined, { policyFile, caFile });
  const owner = await app.signIn("sourced-owner@example.test");
  const reader = await app.signIn("sourced-reader@example.test");
  const stranger = await app.signIn("sourced-stranger@example.test");
  const call = (path: string, cookie: string, body?: object) =>
    app.request(`/shell/api/${path}`, {
      method: body ? "POST" : "GET",
      headers: { cookie, origin: app.origin, "Content-Type": "application/json" },
      ...(body && { body: JSON.stringify(body) }),
    });
  const chatOf = async (cookie: string) => {
    const response = await call("chats", cookie, { title: "Cajas del norte" });
    assert.equal(response.status, 201);
    return ((await response.json()) as { chat: { id: string; workspaceId: string } }).chat;
  };
  const chat = await chatOf(owner);
  const readerWorkspace = (await chatOf(reader)).workspaceId;
  await chatOf(stranger);
  const ownerUser = await (await app.rpc({ cookie: owner })).whoAmI();
  const readerUser = await (await app.rpc({ cookie: reader })).whoAmI();
  const ownerGrant = { orgId: ownerUser.orgId, workspaceId: chat.workspaceId, userId: ownerUser.id };
  const readerGrant = { orgId: readerUser.orgId, workspaceId: readerWorkspace, userId: readerUser.id };
  const grantReader = (granted: boolean) => {
    const grants = granted ? [ownerGrant, readerGrant] : [ownerGrant];
    writeFileSync(policyFile, JSON.stringify([{ ...inventory, endpoint, grants }]));
  };
  grantReader(true);

  const prompt = "¿Cuántas cajas?";
  const reply = "Hay 43 cajas en total: 18 en el norte y 25 en el sur.";
  const turn = await call(`chats/${chat.id}/messages`, owner, {
    requestId: "sourced",
    prompt,
    sourceIds: [inventory.id],
  });
  assert.equal(turn.status, 200);
  assert.ok((await turn.text()).includes(reply));

  const preview = await call(`chats/${chat.id}/share`, owner);
  assert.equal(preview.status, 200);
  const body = (await preview.json()) as { version: string; sources: string[] };
  assert.deepEqual(Object.keys(body).sort(), ["snapshot", "sources", "version"]);
  assert.deepEqual(body.sources, ["Inventario"]);
  assert.doesNotMatch(JSON.stringify(body), /inventory|AGOS_MCP/);

  const refused = await call(`chats/${chat.id}/share`, owner, {
    email: "sourced-stranger@example.test",
    version: body.version,
  });
  assert.equal(refused.status, 403);
  assert.deepEqual(await refused.json(), { error: "Esta persona no puede leer todas las fuentes de este chat" });
  const issued = await call(`chats/${chat.id}/share`, owner, {
    email: "sourced-reader@example.test",
    version: body.version,
  });
  assert.equal(issued.status, 201);
  const { id } = (await issued.json()) as { id: string };
  const opened = await call(`shared-chats/${id}`, reader);
  assert.equal(opened.status, 200, "control: an entitled recipient reads the snapshot");
  assert.deepEqual(await opened.json(), {
    title: "Cajas del norte",
    messages: [
      { role: "user", text: prompt },
      { role: "assistant", text: reply },
    ],
  });

  grantReader(false);
  const lapsed = await call(`shared-chats/${id}`, reader);
  assert.equal(lapsed.status, 403);
  assert.equal(lapsed.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await lapsed.json(), { error: "No tienes acceso a las fuentes de este contenido" });
  for (const cookie of [reader, stranger]) {
    assert.deepEqual(await (await call("share-grants", cookie)).json(), { grants: [] });
  }
  assert.equal((await call(`shared-chats/${id}`, stranger)).status, 404);
  assert.equal((await call(`chats/${chat.id}/share`, owner)).status, 200, "the owner is never checked");
  grantReader(true);
  assert.equal((await call(`shared-chats/${id}`, reader)).status, 200, "nothing is cached across requests");

  using db = new DatabaseSync(app.db, { readOnly: true });
  const audit = db
    .prepare("SELECT kind, detail FROM audit_event WHERE kind = 'chat_share.refused' ORDER BY sequence")
    .all()
    .map(({ kind, detail }) => ({ kind, detail: JSON.parse(detail as string) }));
  assert.equal(audit.length, 2);
  for (const { detail } of audit) assert.match(detail.requirement, /^[0-9a-f]{64}$/u);
  assert.doesNotMatch(JSON.stringify(db.prepare("SELECT * FROM audit_event").all()), /inventory|Inventario|AGOS_MCP/u);
});

test("a Blueprint installs an empty independent app for an actively granted recipient", async (t) => {
  const issuer = await startIssuer();
  const model = await startModelFixture();
  t.after(issuer.close);
  t.after(model.close);
  const app = await kernel(t, issuer.issuer, 3600, undefined, model.endpoint);
  const owner = await app.signIn("blueprint-owner@example.test");
  const recipient = await app.signIn("blueprint-recipient@example.test");
  const other = await app.signIn("blueprint-other@example.test");
  const request = (path: string, cookie = owner, body?: object, method = body ? "POST" : "GET") =>
    app.request(`/shell/api/${path}`, {
      method,
      headers: { cookie, origin: app.origin, "content-type": "application/json" },
      ...(body && { body: JSON.stringify(body) }),
    });
  async function json<T>(response: Response, status = 200) {
    assert.equal(response.status, status, response.url);
    return (await response.json()) as T;
  }
  const { chat } = await json<{ chat: { id: string; workspaceId: string } }>(await request("chats", owner, {}), 201);
  await (
    await request(`chats/${chat.id}/messages`, owner, {
      prompt: "Crea una app de lista para la mudanza",
      requestId: "brief",
    })
  ).text();
  const { drafts } = await json<{ drafts: { id: string }[] }>(await request(`chats/${chat.id}`));
  const [draft] = drafts;
  assert.ok(draft);
  assert.equal((await request(`apps/${draft.id}/blueprint`)).status, 404);
  const { appId } = await json<{ appId: string }>(await request(`drafts/${draft.id}/confirm`, owner, {}));
  const appPath = `apps/${appId}`;
  assert.equal((await request(`${appPath}/add`, owner, { text: "Private item" })).status, 200);
  const publishPath = `${appPath}/blueprint`;
  assert.equal((await request(publishPath, other)).status, 404);
  const preview = await request(publishPath);
  const { spec, version } = await json<{ spec: { title: string }; version: string }>(preview);
  assert.deepEqual(spec, { version: 1, kind: "checklist", title: "Lista de mudanza" });
  const email = "blueprint-recipient@example.test";
  assert.equal((await request(publishPath, owner, { email, version: "a".repeat(64) })).status, 409);
  assert.equal((await request(publishPath, owner, { email, version, spec })).status, 400);
  const published = await request(publishPath, owner, { email, version });
  const { id } = await json<{ id: string }>(published, 201);
  const shared = `/shell/api/shared-blueprints/${id}`;
  assert.equal((await app.request(shared)).status, 401);
  const path = `shared-blueprints/${id}`;
  assert.equal((await request(path, owner)).status, 404);
  assert.equal((await request(path, other)).status, 404);
  assert.equal((await request(`shared-chats/${id}`, recipient)).status, 404);
  const { callback, attempt } = await app.begin(
    "blueprint-recipient@example.test",
    `/auth/shell/login?next=/shell/shared-blueprints/${id}`,
  );
  assert.equal(
    (await app.request(callback.href, { headers: { cookie: attempt } })).headers.get("location"),
    `/shell/shared-blueprints/${id}`,
  );
  assert.deepEqual(await json(await request("blueprint-grants", recipient)), { grants: [] });
  const ownerGrants = await json<{
    grants: { id: string; title: string; recipientEmail: string; revokedAt: number | null }[];
  }>(await request("blueprint-grants"));
  assert.deepEqual(
    ownerGrants.grants.map(({ id, title, recipientEmail, revokedAt }) => ({ id, title, recipientEmail, revokedAt })),
    [{ id, title: spec.title, recipientEmail: email, revokedAt: null }],
  );
  const allowed = await request(path, recipient);
  assert.equal(allowed.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await allowed.json(), { spec });
  const install = (body: object, cookie = recipient) => request(`${path}/install`, cookie, body);
  assert.equal((await install({ workspaceId: chat.workspaceId, requestId: "same" })).status, 404);
  assert.equal((await install({ workspaceId: null, requestId: "same" }, other)).status, 404);
  const copies = await Promise.all(
    Array.from({ length: 2 }, async () => {
      const response = await install({ workspaceId: null, requestId: "same" });
      return (await json<{ appId: string }>(response)).appId;
    }),
  );
  const [copy] = copies;
  assert.ok(copy && copy !== appId);
  assert.deepEqual(copies, [copy, copy]);
  const { workspaces } = await json<{ workspaces: { id: string }[] }>(await request("workspaces", recipient));
  assert.equal(workspaces.length, 1);
  const workspaceId = workspaces[0]?.id;
  assert.deepEqual(await (await request("apps", recipient)).json(), { apps: [{ id: copy, name: spec.title }] });
  assert.equal((await request(appPath, recipient)).status, 404);
  assert.equal((await request(`apps/${copy}`, owner)).status, 404);
  assert.deepEqual(await (await request(`apps/${copy}`, recipient)).json(), {
    title: spec.title,
    items: [],
    capacity: 20,
  });
  await request(`apps/${copy}/add`, recipient, { text: "Recipient item" });
  const original = await json<{ items: { text: string; done: boolean }[] }>(await request(appPath));
  assert.equal(original.items.at(-1)?.text, "Private item");
  assert.ok(!original.items.some(({ text }) => text === "Recipient item"));
  {
    using db = new DatabaseSync(app.db, { readOnly: true });
    assert.deepEqual(
      db
        .prepare("SELECT binding, methods FROM capability_grant WHERE app_id = ?")
        .all(copy)
        .map((row) => ({ ...row })),
      [{ binding: "ITEMS", methods: '["get","put"]' }],
    );
  }
  assert.equal((await request(path, recipient, undefined, "DELETE")).status, 404);
  if (!live) await app.restart();
  assert.deepEqual(await json(await install({ workspaceId, requestId: "same" })), { appId: copy });
  assert.equal((await request(path, owner, undefined, "DELETE")).status, 204);
  if (!live) await app.restart();
  assert.equal((await request(path, recipient)).status, 404);
  assert.equal((await install({ workspaceId, requestId: "new" })).status, 404);
  assert.equal((await install({ workspaceId, requestId: "same" })).status, 404);
  assert.deepEqual(await (await request(`apps/${copy}`, recipient)).json(), {
    title: spec.title,
    items: [{ text: "Recipient item", done: false }],
    capacity: 20,
  });
});

test("sourced chat history cannot reach an external model without opt-in, even with no source policy", async (t) => {
  const issuer = await startIssuer();
  t.after(issuer.close);
  const model = await startModelFixture();
  t.after(model.close);
  const app = await kernel(t, issuer.issuer, 3600, undefined, model.endpoint);
  const cookie = await app.signIn("owner@example.test");
  const headers = { cookie, origin: app.origin, "Content-Type": "application/json" };
  const create = async () => {
    const response = await app.request("/shell/api/chats", { method: "POST", headers, body: "{}" });
    assert.equal(response.status, 201);
    return ((await response.json()) as { chat: { id: string } }).chat.id;
  };
  const send = (chatId: string, requestId: string) =>
    app.request(`/shell/api/chats/${chatId}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "Hola", requestId }),
    });
  const sourced = await create();
  const unsourced = await create();
  const initialReply = await send(sourced, "req-1");
  assert.equal(initialReply.status, 200);
  await initialReply.text();
  const db = new DatabaseSync(app.db);
  markSourced(db, sourced);
  db.prepare("UPDATE chat_turn SET assistant_message = ? WHERE chat_id = ?").run("Private source text", sourced);
  db.close();

  const originalFetch = globalThis.fetch;
  const external = "https://external-model.example.test";
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    return url.origin === external
      ? originalFetch(new URL(url.pathname, model.endpoint), init)
      : originalFetch(input, init);
  });
  await app.restart(`${external}/v1`);
  assert.equal((await send(sourced, "req-2")).status, 403);
  assert.equal(model.calls.length, 1);
  const plainReply = await send(unsourced, "req-1");
  assert.equal(plainReply.status, 200);
  await plainReply.text();
  assert.equal(model.calls.length, 2);

  await app.restart(`${external}/v1`, true);
  const allowedReply = await send(sourced, "req-2");
  assert.equal(allowedReply.status, 200);
  await allowedReply.text();
  assert.match(JSON.stringify(model.calls[2]), /Private source text/);
});

test("the Shell serves its bundled fonts from its own origin", {
  skip: live && "needs an in-process kernel",
}, async (t) => {
  const issuer = await startIssuer();
  t.after(issuer.close);
  const dist = mkdtempSync(join(tmpdir(), "agos-shell-dist-"));
  t.after(() => rmSync(dist, { recursive: true, force: true }));
  mkdirSync(join(dist, "assets"));
  const font = Buffer.from("wOF2 test font");
  writeFileSync(join(dist, "assets", "Sans-a1B2.woff2"), font);
  const app = await kernel(t, issuer.issuer, 3600, undefined, undefined, pathToFileURL(`${dist}/`));
  const response = await app.request("/shell/assets/Sans-a1B2.woff2");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "font/woff2");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.match(response.headers.get("content-security-policy") ?? "", /^default-src 'self';/);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), font);
  assert.equal((await app.request("/shell/assets/missing.woff")).status, 404);
});

test("Shell shares the OIDC session and starts only authorized, bounded and cancellable replies", async (t) => {
  const issuer = await startIssuer();
  t.after(issuer.close);
  const model = await startModelFixture();
  t.after(model.close);
  const app = await kernel(t, issuer.issuer, 3600, undefined, model.endpoint);
  const { callback, attempt } = await app.begin("member@example.test", "/auth/shell/login?next=https://foreign.test");
  const login = await app.request(callback.href, { headers: { cookie: attempt } });
  assert.equal(login.status, 303);
  assert.equal(login.headers.get("location"), "/shell");
  const cookie = login.headers
    .getSetCookie()
    .find((value) => value.startsWith("agos_session="))
    ?.split(";")[0];
  assert.ok(cookie);
  assert.equal((await (await app.rpc({ cookie })).whoAmI()).email, "member@example.test");
  assert.equal((await app.request("/shell/session", { headers: { cookie } })).status, 204);
  const workspaces = await app.request("/shell/api/workspaces", { headers: { cookie } });
  assert.equal(workspaces.status, 200);
  assert.equal(((await workspaces.json()) as { appDraftEnabled: boolean }).appDraftEnabled, true);

  const created = await app.request("/shell/api/chats", {
    method: "POST",
    headers: { cookie, origin: app.origin, "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(created.status, 201);
  const { chat: createdChat } = (await created.json()) as { chat: { id: string; workspaceId: string } };

  let seq = 0;
  function chat(body: unknown, session = cookie ?? "", origin = app.origin, signal?: AbortSignal) {
    return app.request(`/shell/api/chats/${createdChat.id}/messages`, {
      method: "POST",
      headers: { cookie: session, origin, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: signal ?? null,
    });
  }
  assert.equal((await chat({ prompt: "Hola", requestId: `r-${++seq}` }, "")).status, 401);
  assert.equal((await chat({ prompt: "Hola", requestId: `r-${++seq}` }, cookie, "https://foreign.test")).status, 403);
  assert.equal((await chat({ prompt: "Hola", requestId: `r-${++seq}` }, cookie, "")).status, 403);
  assert.equal((await chat({ prompt: "Hola", requestId: `r-${++seq}`, model: "unauthorized" })).status, 400);
  assert.equal(
    (await chat({ prompt: "Hola", requestId: `r-${++seq}`, messages: [{ role: "user", content: "spoof" }] })).status,
    400,
  );
  assert.equal((await chat({ prompt: "x".repeat(20_000), requestId: `r-${++seq}` })).status, 413);
  assert.equal(model.calls.length, 0);

  const control = await chat({ prompt: "Hola", requestId: `r-${++seq}` });
  assert.equal(control.status, 200);
  assert.equal(control.headers.get("x-vercel-ai-ui-message-stream"), "v1");
  assert.equal(control.headers.get("cache-control"), "private, no-store");
  assert.equal(control.headers.get("vary"), "Cookie");
  const events = await control.text();
  assert.match(events, /"delta":"Hola desde ".*\n[\s\S]*"delta":"el modelo local\."/);
  assert.match(events, /data: \[DONE\]/);
  assert.deepEqual(model.calls[0]?.messages, [
    {
      role: "system",
      content:
        "Responde en español. Si la persona pide una app o describe algo que quiere registrar o seguir, como una lista de tareas, un formulario de registro o un seguimiento de solicitudes, llama a proposeApp para proponer un borrador.",
    },
    { role: "user", content: "Hola" },
  ]);
  assert.equal(model.calls[0]?.model, "test-model");
  assert.equal(model.calls[0]?.stream, true);

  async function partial(response: Response) {
    const reader = response.body?.getReader();
    assert.ok(reader);
    let output = "";
    while (!output.includes('"delta":"Hola desde "')) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      output += Buffer.from(chunk.value ?? []).toString();
    }
    return reader;
  }
  async function waitForDisconnect(count: number) {
    for (let i = 0; i < 100 && model.disconnected < count; i++) await setTimeout(10);
    assert.equal(model.disconnected, count);
  }
  const abort = new AbortController();
  await partial(await chat({ prompt: "Respuesta lenta", requestId: `r-${++seq}` }, cookie, app.origin, abort.signal));
  assert.equal((await chat({ prompt: "Hola", requestId: `r-${++seq}` })).status, 409);
  abort.abort();
  await waitForDisconnect(1);

  const logoutStream = await partial(await chat({ prompt: "Respuesta lenta", requestId: `r-${++seq}` }));
  assert.equal(
    (await app.request("/auth/logout", { method: "POST", headers: { cookie, origin: app.origin } })).status,
    204,
  );
  await waitForDisconnect(2);
  await assert.rejects(() => logoutStream.read());
  assert.equal((await chat({ prompt: "Hola", requestId: `r-${++seq}` })).status, 401);

  const expiring = await app.signIn("member@example.test");
  await partial(await chat({ prompt: "Respuesta lenta", requestId: `r-${++seq}` }, expiring));
  const db = new DatabaseSync(app.db);
  db.exec("UPDATE session SET expires = 0");
  db.close();
  await waitForDisconnect(3);
  assert.equal((await chat({ prompt: "Hola", requestId: `r-${++seq}` }, expiring)).status, 401);
  assert.equal(model.calls.length, 4);

  const catalogSession = await app.signIn("member@example.test");
  const generated = await (
    await chat({ prompt: "Organiza una mudanza en una lista de tareas", requestId: `r-${++seq}` }, catalogSession)
  ).text();
  assert.match(
    generated,
    /"type":"tool-output-available","toolCallId":"call_surface","output":\{"version":1,"blocks":\[/,
  );
  assert.match(generated, /"kind":"checklist","title":"Antes de la mudanza"/);

  const refused = await (
    await chat({ prompt: "Muestra una vista no compatible", requestId: `r-${++seq}` }, catalogSession)
  ).text();
  assert.match(refused, /"type":"tool-(input|output)-error"/);
  assert.doesNotMatch(refused, /"type":"tool-output-available"/);
  assert.match(refused, /"delta":"Aquí tienes la propuesta\."/);
});

test("reopening or replaying a completed chat preserves Display UI, even without assistant text", async (t) => {
  const issuer = await startIssuer();
  t.after(issuer.close);
  const model = await startModelFixture();
  t.after(model.close);
  const app = await kernel(t, issuer.issuer, 3600, undefined, model.endpoint);
  const owner = await app.signIn("owner@example.test");
  const post = (path: string, body: object) =>
    app.request(path, {
      method: "POST",
      headers: { cookie: owner, origin: app.origin, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const created = await post("/shell/api/chats", {});
  assert.equal(created.status, 201);
  const { chat } = (await created.json()) as { chat: { id: string } };
  const path = `/shell/api/chats/${chat.id}`;
  const prompts = ["Organiza una mudanza en una lista de tareas", surfaceOnlyPrompt];
  const bodies = prompts.map((prompt, index) => ({ requestId: `cards-${index}`, prompt }));
  const surfaces = [];
  for (const body of bodies) {
    const response = await post(`${path}/messages`, body);
    assert.equal(response.status, 200);
    const output = (await response.text())
      .split("\n")
      .find((line) => line.startsWith('data: {"type":"tool-output-available"'));
    assert.ok(output, "Display UI arrived in the live stream");
    const { output: surface } = JSON.parse(output.slice(6));
    assert.equal(surface.blocks[1].title, "Antes de la mudanza");
    surfaces.push(surface);
  }

  await app.restart(model.endpoint);
  const reopened = await app.request(path, { headers: { cookie: owner } });
  assert.equal(reopened.status, 200);
  const { turns } = (await reopened.json()) as {
    turns: { assistantMessage: string | null; state: string; displaySurfaces?: unknown[] }[];
  };
  assert.deepEqual(
    turns.map(({ state, assistantMessage, displaySurfaces }) => ({ state, assistantMessage, displaySurfaces })),
    surfaces.map((surface, index) => ({
      state: "completed",
      assistantMessage: index === 0 ? "Aquí tienes la propuesta." : null,
      displaySurfaces: [surface],
    })),
    "the history response retains the same validated cards as the live stream",
  );
  const replayed = await post(`${path}/messages`, bodies[1]!);
  assert.equal(replayed.status, 200);
  const events = await replayed.text();
  assert.match(events, /"type":"tool-input-available".*"toolName":"displayUi"/);
  assert.match(events, /"type":"tool-output-available".*"title":"Antes de la mudanza"/);
  assert.equal(model.calls.length, 2, "idempotent replay does not ask the model again");
});

test("an invalid Display UI call does not fail a turn with a valid app draft", async (t) => {
  const issuer = await startIssuer();
  t.after(issuer.close);
  const model = await startModelFixture();
  t.after(model.close);
  const app = await kernel(t, issuer.issuer, 3600, undefined, model.endpoint);
  const cookie = await app.signIn("owner@example.test");
  const post = (path: string, body: object) =>
    app.request(path, {
      method: "POST",
      headers: { cookie, origin: app.origin, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const { chat } = (await (await post("/shell/api/chats", {})).json()) as { chat: { id: string } };
  const path = `/shell/api/chats/${chat.id}`;
  const response = await post(`${path}/messages`, {
    requestId: "mixed",
    prompt: draftWithInvalidSurfacePrompt,
  });
  assert.equal(response.status, 200);
  const events = await response.text();
  assert.match(events, /"type":"tool-input-error","toolCallId":"call_surface","toolName":"displayUi"/);
  assert.doesNotMatch(events, /"type":"tool-output-available","toolCallId":"call_surface"/);
  assert.match(events, /"type":"tool-output-available","toolCallId":"call_app","output":\{"draftId":/);

  const reopened = await app.request(path, { headers: { cookie } });
  assert.equal(reopened.status, 200);
  const { turns, drafts } = (await reopened.json()) as {
    turns: { state: string; assistantMessage: string | null; displaySurfaces: unknown[] }[];
    drafts: { state: string }[];
  };
  assert.equal(drafts[0]?.state, "previewed");
  assert.equal(turns[0]?.state, "completed");
  assert.equal(turns[0]?.assistantMessage, "Aquí tienes la propuesta.");
  assert.deepEqual(turns[0]?.displaySurfaces, []);

  const draftOnly = await post(`${path}/messages`, {
    requestId: "draft-only",
    prompt: draftOnlyWithInvalidSurfacePrompt,
  });
  assert.equal(draftOnly.status, 200);
  const draftEvents = await draftOnly.text();
  assert.match(draftEvents, /"type":"tool-input-error","toolCallId":"call_surface","toolName":"displayUi"/);
  assert.match(draftEvents, /"type":"tool-output-available","toolCallId":"call_app","output":\{"draftId":/);

  const invalidOnly = await post(`${path}/messages`, {
    requestId: "invalid-only",
    prompt: invalidSurfaceOnlyPrompt,
  });
  assert.equal(invalidOnly.status, 200);
  const invalidEvents = await invalidOnly.text();
  assert.match(invalidEvents, /"type":"tool-input-error","toolCallId":"call_surface","toolName":"displayUi"/);
  assert.doesNotMatch(invalidEvents, /"type":"(?:text-delta|tool-output-available)"/);
  const { turns: reopenedTurns } = (await (await app.request(path, { headers: { cookie } })).json()) as {
    turns: { state: string; assistantMessage: string | null; displaySurfaces: unknown[] }[];
  };
  assert.deepEqual(
    reopenedTurns.map(({ state, assistantMessage, displaySurfaces }) => ({ state, assistantMessage, displaySurfaces })),
    [
      { state: "completed", assistantMessage: "Aquí tienes la propuesta.", displaySurfaces: [] },
      { state: "completed", assistantMessage: null, displaySurfaces: [] },
      { state: "failed", assistantMessage: null, displaySurfaces: [] },
    ],
  );
});

test("a chat brief previews privately, cancels terminally, and confirms one persistent checklist", async (t) => {
  const issuer = await startIssuer();
  t.after(issuer.close);
  const model = await startModelFixture();
  t.after(model.close);
  const app = await kernel(t, issuer.issuer, 3600, undefined, model.endpoint);
  const cookie = await app.signIn("owner@example.test");
  const foreign = await app.signIn("other@example.test");
  const prompt = "Crea una app de lista para la mudanza";
  const get = (path: string, user = cookie) => app.request(`/shell/api/${path}`, { headers: { cookie: user } });
  const post = (path: string, body: unknown = {}, user = cookie, origin = app.origin) =>
    app.request(`/shell/api/${path}`, {
      method: "POST",
      headers: { cookie: user, origin, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const { chat } = (await (await post("chats")).json()) as { chat: { id: string } };
  const chatPath = `chats/${chat.id}`;
  const draftsOfChat = async () =>
    (await (await get(chatPath)).json()) as { drafts: { id: string; state: string; spec: unknown }[] };
  assert.deepEqual((await draftsOfChat()).drafts, []);
  async function propose(requestId: string) {
    const stream = await post(`${chatPath}/messages`, { prompt, requestId });
    assert.match(await stream.text(), /"toolCallId":"call_app","output":\{"draftId":/);
    const { drafts } = await draftsOfChat();
    const draft = drafts.find((value) => value.state === "previewed");
    assert.ok(draft);
    assert.deepEqual(draft.spec, {
      version: 1,
      kind: "checklist",
      title: "Lista de mudanza",
      items: ["Reserva el transporte", "Consigue cajas"],
    });
    return `drafts/${draft.id}`;
  }

  const cancelled = await propose("cancel");
  assert.deepEqual(await (await get("apps")).json(), { apps: [] });
  {
    using db = new DatabaseSync(app.db);
    for (const table of ["bundle", "app", "process"]) {
      assert.equal(db.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count, 0);
    }
  }
  assert.equal((await get(chatPath, foreign)).status, 404);
  assert.equal((await post(`${cancelled}/cancel`, {}, foreign)).status, 404);
  assert.equal((await post(`${cancelled}/confirm`, {}, foreign)).status, 404);
  assert.equal((await post(`${cancelled}/cancel`)).status, 204);
  assert.equal((await post(`${cancelled}/confirm`)).status, 409);

  const preview = await propose("confirm");
  assert.equal((await post(`${preview}/confirm`, {}, cookie, "https://other.test")).status, 403);
  assert.equal((await post(`${preview}/confirm`, { grant: "NOTES" })).status, 400);
  const decide = () =>
    post(`${preview}/confirm`).then(async (response) => {
      assert.equal(response.status, 200);
      return (await response.json()) as { appId: string };
    });
  const [first, second] = await Promise.all([decide(), decide()]);
  assert.deepEqual(first, second);
  const { appId } = first;
  assert.equal((await post(`${preview}/cancel`)).status, 409);
  assert.deepEqual(await (await get("apps")).json(), { apps: [{ id: appId, name: "Lista de mudanza" }] });
  assert.deepEqual(await (await get("apps", foreign)).json(), { apps: [] });
  {
    using db = new DatabaseSync(app.db);
    assert.equal(db.prepare("SELECT count(*) AS count FROM app").get()?.count, 1);
    const files = db
      .prepare("SELECT path, bytes FROM bundle_file JOIN blob USING (org_id) WHERE blob_hash = hash")
      .all();
    assert.equal(files.length, 1);
    assert.equal(files[0]?.path, "checklist-app.js");
    const source = Buffer.from(files[0]?.bytes as Uint8Array).toString();
    assert.ok(!source.includes(prompt) && !source.includes(chat.id));
    assert.deepEqual(
      db
        .prepare("SELECT binding, methods FROM capability_grant")
        .all()
        .map((row) => ({ ...row })),
      [{ binding: "ITEMS", methods: '["get","put"]' }],
    );
  }
  const appPath = `apps/${appId}`;
  assert.equal((await get(appPath, foreign)).status, 404);
  assert.equal((await post(`${appPath}/toggle`, { index: 0, done: true }, foreign)).status, 404);
  assert.equal((await post(`${appPath}/add`, { text: " " })).status, 400);
  type View = { items: { text: string; done: boolean }[] };
  const initial = (await (await get(appPath)).json()) as View;
  assert.deepEqual(
    initial.items.map(({ done }: { done: boolean }) => done),
    [false, false],
  );
  const toggled = (await (await post(`${appPath}/toggle`, { index: 0, done: true })).json()) as View;
  assert.equal(toggled.items[0]?.done, true);
  const added = (await (await post(`${appPath}/add`, { text: " Etiquetas " })).json()) as View;
  assert.deepEqual(added.items.at(-1), { text: "Etiquetas", done: false });
  if (!live) {
    await app.restart();
    assert.deepEqual(await (await get(appPath)).json(), added);
    assert.deepEqual(await decide(), first);
  }
});

test("only the owner reaches the flow routes, and the owner builds, runs, approves, drops, and reads a flow", async (t) => {
  const issuer = await startIssuer();
  t.after(issuer.close);
  const model = await startModelFixture();
  t.after(model.close);
  const app = await kernel(t, issuer.issuer, 3600, undefined, model.endpoint);
  const cookie = await app.signIn("owner@example.test");
  const foreign = await app.signIn("other@example.test");
  const call = (method: string, path: string, body?: unknown, user = cookie) =>
    app.request(`/shell/api/${path}`, {
      method,
      headers: { cookie: user, origin: app.origin, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const get = (path: string, user = cookie) => call("GET", path, undefined, user);
  const post = (path: string, body: unknown = {}, user = cookie) => call("POST", path, body, user);
  const { chat } = (await (await post("chats")).json()) as { chat: { id: string; workspaceId: string } };
  const stream = await post(`chats/${chat.id}/messages`, {
    prompt: "Crea una app de lista para la mudanza",
    requestId: "a",
  });
  assert.match(await stream.text(), /"toolCallId":"call_app"/);
  const { drafts } = (await (await get(`chats/${chat.id}`)).json()) as { drafts: { id: string }[] };
  const confirmed = await post(`drafts/${drafts[0]?.id}/confirm`);
  const { appId } = (await confirmed.json()) as { appId: string };
  const listPath = `flows?workspaceId=${chat.workspaceId}`;

  assert.equal((await get(listPath, foreign)).status, 404);
  assert.deepEqual(await (await get(listPath)).json(), {
    flows: [],
    apps: [
      {
        id: appId,
        name: "Lista de mudanza",
        methods: [
          { name: "view", params: [] },
          { name: "add", params: ["texto"] },
          { name: "toggle", params: ["índice", "hecho"] },
        ],
      },
    ],
  });
  const spec = {
    version: 1,
    nodes: [
      { id: "start", kind: "trigger.manual" },
      { id: "read", kind: "app.invoke", appId, method: "view", arguments: [] },
      {
        id: "gate",
        kind: "branch",
        cases: [{ read: { source: "node", node: "read", pointer: "/items/1" }, compare: "exists", to: "ask" }],
      },
      { id: "ask", kind: "approval" },
      { id: "close", kind: "app.invoke", appId, method: "add", arguments: [{ constant: "Entregar llaves" }] },
    ],
    edges: [
      { from: "start", to: "read" },
      { from: "read", to: "gate" },
      { from: "gate", to: "ask" },
      { from: "ask", to: "close" },
    ],
  };
  const create = { workspaceId: chat.workspaceId, name: "Mudanza", spec };
  assert.equal((await post("flows", create, foreign)).status, 404);
  const refused = await post("flows", { ...create, spec: { ...spec, edges: spec.edges.slice(0, 3) } });
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), { error: "Hay un nodo que el disparador no alcanza." });
  const created = await post("flows", create);
  assert.equal(created.status, 201);
  const { flow } = (await created.json()) as { flow: { id: string } };
  const flowPath = `flows/${flow.id}`;
  for (const refusal of [
    get(flowPath, foreign),
    call("PATCH", flowPath, { spec }, foreign),
    post(`${flowPath}/enable`, {}, foreign),
    post(`${flowPath}/run`, {}, foreign),
    get(`${flowPath}/runs`, foreign),
  ]) {
    assert.deepEqual(await (await refusal).json(), { error: "Ese flujo no está disponible." });
  }
  assert.equal((await post(`${flowPath}/enable`)).status, 200);
  const ran = (await (await post(`${flowPath}/run`)).json()) as {
    run: { id: string; state: string; steps: { id: string; nodeId: string; state: string }[] };
    spec: unknown;
  };
  assert.equal(ran.run.state, "waiting");
  assert.deepEqual(ran.spec, spec);
  const ask = ran.run.steps.find(({ nodeId }) => nodeId === "ask");
  assert.equal(ask?.state, "waiting");
  const runPath = `flow-runs/${ran.run.id}`;
  for (const refusal of [
    get(runPath, foreign),
    post(`${runPath}/steps/${ask?.id}/approve`, {}, foreign),
    post(`${runPath}/steps/${ask?.id}/deny`, {}, foreign),
    post(`${runPath}/retry`, {}, foreign),
    post(`${runPath}/drop`, {}, foreign),
  ]) {
    const refused = await refusal;
    assert.equal(refused.status, 404);
    assert.deepEqual(await refused.json(), { error: "Ese flujo no está disponible." });
  }
  assert.equal(((await (await get(runPath)).json()) as { run: { state: string } }).run.state, "waiting");
  const approved = (await (await post(`${runPath}/steps/${ask?.id}/approve`)).json()) as {
    run: { state: string; steps: { nodeId: string; state: string }[] };
  };
  assert.equal(approved.run.state, "done");
  assert.deepEqual(
    approved.run.steps.map(({ nodeId, state }) => [nodeId, state]),
    [
      ["start", "done"],
      ["read", "done"],
      ["gate", "done"],
      ["ask", "done"],
      ["close", "done"],
    ],
  );
  const { runs } = (await (await get(`${flowPath}/runs`)).json()) as { runs: { trigger: string; state: string }[] };
  assert.deepEqual(
    runs.map(({ trigger, state }) => ({ trigger, state })),
    [{ trigger: "trigger.manual", state: "done" }],
  );
  const view = (await (await get(`apps/${appId}`)).json()) as { items: { text: string }[] };
  assert.equal(view.items.at(-1)?.text, "Entregar llaves");
  const listed = (await (await get(listPath)).json()) as { flows: { id: string; enabled: boolean }[] };
  assert.deepEqual(
    listed.flows.map(({ id, enabled }) => ({ id, enabled })),
    [{ id: flow.id, enabled: true }],
  );

  // The owner reaches retry and drop: a waiting run has no unknown step to retry, and a paused run can be dropped.
  const second = (await (await post(`${flowPath}/run`)).json()) as { run: { id: string; state: string } };
  assert.equal(second.run.state, "waiting");
  const secondPath = `flow-runs/${second.run.id}`;
  const retried = await post(`${secondPath}/retry`);
  assert.equal(retried.status, 409);
  assert.deepEqual(await retried.json(), { error: "El paso no está en un estado desconocido." });
  assert.equal((await post(`${flowPath}/disable`)).status, 200);
  assert.equal((await post(`${secondPath}/drop`, {}, foreign)).status, 404);
  const dropped = await post(`${secondPath}/drop`);
  assert.equal(dropped.status, 200);
  assert.equal(((await dropped.json()) as { run: { state: string } }).run.state, "failed");
});

test("the agent proposes a flow in a chat, only the owner reaches it, and the confirmed flow is disabled until enabled", async (t) => {
  const issuer = await startIssuer();
  t.after(issuer.close);
  const model = await startModelFixture();
  t.after(model.close);
  const app = await kernel(t, issuer.issuer, 3600, undefined, model.endpoint, undefined, undefined, {
    AGOS_MODEL_TOOLS: "display-ui,app-draft,flow-draft",
  });
  const cookie = await app.signIn("owner@example.test");
  const foreign = await app.signIn("other@example.test");
  const call = (method: string, path: string, body?: unknown, user = cookie) =>
    app.request(`/shell/api/${path}`, {
      method,
      headers: { cookie: user, origin: app.origin, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const get = (path: string, user = cookie) => call("GET", path, undefined, user);
  const post = (path: string, body: unknown = {}, user = cookie) => call("POST", path, body, user);
  const { chat } = (await (await post("chats")).json()) as { chat: { id: string; workspaceId: string } };
  await (
    await post(`chats/${chat.id}/messages`, { prompt: "Crea una app de lista para la mudanza", requestId: "a" })
  ).text();
  const { drafts } = (await (await get(`chats/${chat.id}`)).json()) as { drafts: { id: string }[] };
  const { appId } = (await (await post(`drafts/${drafts[0]?.id}/confirm`)).json()) as { appId: string };

  const stream = await (await post(`chats/${chat.id}/messages`, { prompt: flowPrompt, requestId: "b" })).text();
  assert.match(stream, /"toolCallId":"call_flow","output":\{"proposalId":"[0-9a-f-]{36}"\}/);
  assert.ok(
    model.calls.at(-1)?.messages[0]?.content.includes(`"id":"${appId}"`),
    "the model saw the workspace's App as data",
  );
  const detail = (await (await get(`chats/${chat.id}`)).json()) as {
    flowProposals: { id: string; state: string; flowId: string | null; steps: number; trigger: string }[];
  };
  const [proposal] = detail.flowProposals;
  assert.ok(proposal);
  assert.deepEqual(detail.flowProposals, [
    { id: proposal.id, state: "proposed", flowId: null, steps: 1, trigger: "trigger.manual" },
  ]);
  const listed = (await (await get(`flows?workspaceId=${chat.workspaceId}`)).json()) as { flows: unknown[] };
  assert.deepEqual(listed.flows, [], "proposing created no flow");

  const path = `flow-proposals/${proposal.id}`;
  const missing = "flow-proposals/00000000-0000-4000-8000-000000000000";
  const { spec } = (await (await get(path)).json()) as { spec: unknown };
  const unavailable = { error: "Esa propuesta no está disponible." };
  for (const refusal of [
    get(path, foreign),
    get(missing),
    post(`${path}/confirm`, { name: "Correo", spec }, foreign),
    post(`${missing}/confirm`, { name: "Correo", spec }),
    post(`${path}/cancel`, {}, foreign),
    post(`${missing}/cancel`),
  ]) {
    const response = await refusal;
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), unavailable);
  }
  assert.equal((await post(`${path}/confirm`, { name: "Correo" })).status, 400);
  const confirmed = await post(`${path}/confirm`, { name: "Correo", spec });
  assert.equal(confirmed.status, 201);
  const { flow } = (await confirmed.json()) as { flow: { id: string; enabled: boolean; name: string } };
  assert.deepEqual([flow.name, flow.enabled], ["Correo", false]);
  assert.equal((await post(`${path}/cancel`)).status, 409);
  assert.equal((await post(`flows/${flow.id}/run`)).status, 409, "a confirmed flow is disabled");
  assert.equal((await post(`flows/${flow.id}/enable`)).status, 200);
  const ran = (await (await post(`flows/${flow.id}/run`)).json()) as { run: { state: string } };
  assert.equal(ran.run.state, "done");
  const view = (await (await get(`apps/${appId}`)).json()) as { items: { text: string }[] };
  assert.equal(view.items.at(-1)?.text, "Revisar el correo");

  // A proposed step that reads the run input runs with the input Ejecutar sends, and fails without it.
  const inputStream = await (
    await post(`chats/${chat.id}/messages`, { prompt: inputFlowPrompt, requestId: "d" })
  ).text();
  const inputId = /"toolCallId":"call_flow","output":\{"proposalId":"([0-9a-f-]{36})"\}/.exec(inputStream)?.[1];
  assert.ok(inputId, inputStream);
  const proposed = (await (await get(`flow-proposals/${inputId}`)).json()) as { spec: unknown };
  const titled = (await (
    await post(`flow-proposals/${inputId}/confirm`, { name: "Título", spec: proposed.spec })
  ).json()) as { flow: { id: string } };
  assert.equal((await post(`flows/${titled.flow.id}/enable`)).status, 200);
  const given = await post(`flows/${titled.flow.id}/run`, { input: { titulo: "Pagar la luz" } });
  assert.equal(((await given.json()) as { run: { state: string } }).run.state, "done");
  const titledView = (await (await get(`apps/${appId}`)).json()) as { items: { text: string }[] };
  assert.equal(titledView.items.at(-1)?.text, "Pagar la luz");
  const bare = (await (await post(`flows/${titled.flow.id}/run`)).json()) as { run: { state: string } };
  assert.equal(bare.run.state, "failed", "control: without input the step has nothing to read");

  // A chat that read a source still offers proposeFlow on a turn without sources, and its proposal is sourced.
  const owner = await (await app.rpc({ cookie })).whoAmI();
  {
    using db = new DatabaseSync(app.db);
    const chats = new ChatStore(db, () => assert.fail("The fixture already has a workspace"));
    const started = chats.beginTurn(owner, chat.id, "source", "Consulta el inventario", ["inventory"]);
    assert.equal(started.status, "started");
    assert.ok(
      chats.recordSource(owner, chat.id, started.turn.id, {
        sourceId: "inventory",
        sourceKey: "fixture",
        credentialRef: "AGOS_MCP_CREDENTIAL_TEST",
        label: "Inventario",
        excerpt: "Inventario privado: 18 cajas",
      }),
    );
    assert.ok(chats.finishTurn(owner.orgId, chat.id, started.turn.id, "completed", "Hay 18 cajas."));
  }
  const sourcedStream = await (await post(`chats/${chat.id}/messages`, { prompt: flowPrompt, requestId: "c" })).text();
  const sourcedId = /"toolCallId":"call_flow","output":\{"proposalId":"([0-9a-f-]{36})"\}/.exec(sourcedStream)?.[1];
  assert.ok(sourcedId, sourcedStream);
  const sourcedPath = `flow-proposals/${sourcedId}`;
  assert.equal(((await (await get(sourcedPath)).json()) as { sourced: boolean }).sourced, true);
  const sourcedFlow = await post(`${sourcedPath}/confirm`, { name: "Inventario", spec });
  assert.equal(sourcedFlow.status, 201);
  const carried = (await sourcedFlow.json()) as { flow: { id: string; enabled: boolean }; sourced: boolean };
  assert.deepEqual([carried.flow.enabled, carried.sourced], [false, true]);

  // Enabling it makes the plain list private, and the list keeps the capacity of its template.
  assert.equal((await post(`flows/${carried.flow.id}/enable`)).status, 200);
  const privateView = (await (await get(`apps/${appId}`)).json()) as { private?: true; capacity: number };
  assert.deepEqual([privateView.private, privateView.capacity], [true, 20]);
  // The toggle route bounds the index by the same capacity.
  assert.equal((await post(`apps/${appId}/toggle`, { index: 20, done: true })).status, 400);
  assert.equal((await post(`apps/${appId}/toggle`, { index: 0, done: true })).status, 200, "control");
});

test("only the owner reads an older version of a flow through the Shell", async (t) => {
  const issuer = await startIssuer();
  t.after(issuer.close);
  const app = await kernel(t, issuer.issuer);
  const cookie = await app.signIn("owner@example.test");
  const foreign = await app.signIn("other@example.test");
  const call = (method: string, path: string, body?: unknown, user = cookie) =>
    app.request(`/shell/api/${path}`, {
      method,
      headers: { cookie: user, origin: app.origin, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const manual = { version: 1, nodes: [{ id: "start", kind: "trigger.manual" }], edges: [] };
  const schedule = { version: 1, nodes: [{ id: "start", kind: "trigger.schedule", cron: "0 9 * * 1-5" }], edges: [] };
  const { chat } = (await (await call("POST", "chats", {})).json()) as { chat: { workspaceId: string } };
  const created = await call("POST", "flows", { workspaceId: chat.workspaceId, name: "Versiones", spec: manual });
  const { flow } = (await created.json()) as { flow: { id: string } };
  assert.equal((await call("PATCH", `flows/${flow.id}`, { spec: schedule })).status, 200);
  const older = await call("GET", `flows/${flow.id}?version=1`);
  assert.equal(older.status, 200);
  const { version, latest, spec } = (await older.json()) as { version: number; latest: number; spec: unknown };
  assert.deepEqual({ version, latest, spec }, { version: 1, latest: 2, spec: manual });
  // Control: without a version the route answers the latest one.
  assert.equal(((await (await call("GET", `flows/${flow.id}`)).json()) as { version: number }).version, 2);
  assert.deepEqual(await (await call("GET", `flows/${flow.id}?version=1`, undefined, foreign)).json(), {
    error: "Ese flujo no está disponible.",
  });
  for (const missing of ["3", "0", "uno"]) {
    const refused = await call("GET", `flows/${flow.id}?version=${missing}`);
    assert.equal(refused.status, 409);
    assert.deepEqual(await refused.json(), { error: "Esa versión no existe." });
  }
});

test("a manual run takes an input up to the engine's limit, and a larger one gets its Spanish refusal", async (t) => {
  const issuer = await startIssuer();
  t.after(issuer.close);
  const app = await kernel(t, issuer.issuer);
  const cookie = await app.signIn("owner@example.test");
  const call = (method: string, path: string, body?: unknown) =>
    app.request(`/shell/api/${path}`, {
      method,
      headers: { cookie, origin: app.origin, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const spec = { version: 1, nodes: [{ id: "start", kind: "trigger.manual" }], edges: [] };
  const created = await call("POST", "flows", { name: "Entrada", spec });
  const { flow } = (await created.json()) as { flow: { id: string } };
  assert.equal((await call("POST", `flows/${flow.id}/enable`, {})).status, 200);

  const input = { notas: "x".repeat(20 * 1024) };
  const ran = await call("POST", `flows/${flow.id}/run`, { input });
  assert.equal(ran.status, 200, "a 20 KiB input runs");
  const { run } = (await ran.json()) as { run: { state: string; steps: { output: unknown }[] } };
  assert.equal(run.state, "done");
  assert.deepEqual(run.steps[0]?.output, input);

  // Control: an input over the engine's 1 MiB gets the refusal the run dialog shows.
  const over = await call("POST", `flows/${flow.id}/run`, { input: "x".repeat(MAX_OUTPUT_BYTES) });
  assert.equal(over.status, 413);
  assert.deepEqual(await over.json(), { error: "La entrada del flujo supera 1 MiB." });
  // The other actions keep their small limit.
  const enable = await call("POST", `flows/${flow.id}/enable`, { relleno: "x".repeat(20 * 1024) });
  assert.equal(enable.status, 413);
});

test("a first flow without a workspace lands in the owner's personal workspace", async (t) => {
  const issuer = await startIssuer();
  t.after(issuer.close);
  const app = await kernel(t, issuer.issuer);
  const cookie = await app.signIn("owner@example.test");
  const foreign = await app.signIn("other@example.test");
  const call = (method: string, path: string, body?: unknown, user = cookie) =>
    app.request(`/shell/api/${path}`, {
      method,
      headers: { cookie: user, origin: app.origin, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const workspaces = async (user: string) =>
    ((await (await call("GET", "workspaces", undefined, user)).json()) as { workspaces: { id: string }[] }).workspaces;
  const spec = { version: 1, nodes: [{ id: "start", kind: "trigger.manual" }], edges: [] };
  assert.deepEqual(await workspaces(cookie), []);
  const created = await call("POST", "flows", { name: "Primero", spec });
  assert.equal(created.status, 201);
  const { flow } = (await created.json()) as { flow: { id: string; workspaceId: string } };
  assert.deepEqual(
    (await workspaces(cookie)).map(({ id }) => id),
    [flow.workspaceId],
  );
  // The next flow, and the first chat, use the same workspace: the one the chat route provisions.
  const second = (await (await call("POST", "flows", { name: "Segundo", spec })).json()) as {
    flow: { workspaceId: string };
  };
  assert.equal(second.flow.workspaceId, flow.workspaceId);
  const { chat } = (await (await call("POST", "chats", {})).json()) as { chat: { workspaceId: string } };
  assert.equal(chat.workspaceId, flow.workspaceId);
  // Another person's first flow lands in their own workspace, and they cannot read this one.
  const theirs = (await (await call("POST", "flows", { name: "Ajeno", spec }, foreign)).json()) as {
    flow: { workspaceId: string };
  };
  assert.notEqual(theirs.flow.workspaceId, flow.workspaceId);
  assert.equal((await call("GET", `flows/${flow.id}`, undefined, foreign)).status, 404);
  assert.equal((await call("GET", `flows/${flow.id}`)).status, 200);
  assert.equal((await call("POST", "flows", { name: "Ajeno", spec, other: 1 }, foreign)).status, 400);
});

test("a chat that recorded a source cannot create or confirm app drafts after restart", async (t) => {
  const issuer = await startIssuer();
  t.after(issuer.close);
  const model = await startModelFixture();
  t.after(model.close);
  const app = await kernel(t, issuer.issuer, 3600, undefined, model.endpoint);
  const cookie = await app.signIn("owner@example.test");
  const owner = await (await app.rpc({ cookie })).whoAmI();
  const headers = { cookie, origin: app.origin, "Content-Type": "application/json" };
  const created = await app.request("/shell/api/chats", { method: "POST", headers, body: "{}" });
  assert.equal(created.status, 201);
  const { chat } = (await created.json()) as { chat: { id: string } };
  const chatPath = `/shell/api/chats/${chat.id}`;
  const brief = (requestId: string) =>
    app.request(`${chatPath}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "Crea una app de lista para la mudanza", requestId }),
    });
  const detail = async () =>
    (await (await app.request(chatPath, { headers })).json()) as {
      chat: { externallySourced: boolean };
      drafts: { id: string; state: string }[];
    };
  assert.match(await (await brief("before-source")).text(), /"toolCallId":"call_app","output":\{"draftId":/);
  const [preview] = (await detail()).drafts;
  assert.equal(preview?.state, "previewed");
  assert.ok(preview);
  {
    using db = new DatabaseSync(app.db);
    const chats = new ChatStore(db, () => assert.fail("The fixture already has a workspace"));
    const started = chats.beginTurn(owner, chat.id, "source", "Consulta el inventario", ["inventory"]);
    assert.equal(started.status, "started");
    assert.ok(
      chats.recordSource(owner, chat.id, started.turn.id, {
        sourceId: "inventory",
        sourceKey: "fixture",
        credentialRef: "AGOS_MCP_CREDENTIAL_TEST",
        label: "Inventario",
        excerpt: "Inventario privado: 18 cajas",
      }),
    );
    assert.ok(chats.finishTurn(owner.orgId, chat.id, started.turn.id, "completed", "Hay 18 cajas."));
    const drafts = new AppDrafts(db, () => assert.fail("Provisioning must not run"));
    assert.equal(
      drafts.create(owner, chat.id, { version: 1, kind: "checklist", title: "Inventario", items: ["18 cajas"] }),
      undefined,
    );
  }
  if (!live) await app.restart();
  const reply = await brief("after-source");
  assert.equal(reply.status, 200);
  assert.doesNotMatch(await reply.text(), /"toolCallId":"call_app"/);
  assert.ok(!model.calls.at(-1)?.tools?.some((tool) => tool.function.name === "proposeApp"));
  assert.deepEqual(await detail().then(({ chat, drafts }) => ({ sourced: chat.externallySourced, drafts })), {
    sourced: true,
    drafts: [preview],
  });
  const refused = await app.request(`/shell/api/drafts/${preview.id}/confirm`, { method: "POST", headers, body: "{}" });
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), {
    code: "source_restricted",
    error: "Este chat usó fuentes externas; no se puede crear la app.",
  });
  const cancelled = await app.request(`/shell/api/drafts/${preview.id}/cancel`, {
    method: "POST",
    headers,
    body: "{}",
  });
  assert.equal(cancelled.status, 204);
  assert.equal((await detail()).drafts[0]?.state, "cancelled");
  assert.deepEqual(await (await app.request("/shell/api/apps", { headers })).json(), { apps: [] });
  using db = new DatabaseSync(app.db, { readOnly: true });
  assert.equal(db.prepare("SELECT count(*) AS count FROM bundle").get()?.count, 0);
});

test("private chat history reconstructs context, deduplicates requests, recovers on restart, and isolates owners and orgs", {
  timeout: 25_000,
}, async (t) => {
  const issuer = await startIssuer();
  t.after(issuer.close);
  const model = await startModelFixture();
  t.after(model.close);
  const app = await kernel(t, issuer.issuer, 3600, undefined, model.endpoint);
  const otherOrg = await kernel(t, issuer.issuer, 3600, undefined, model.endpoint);

  const ownerCookie = await app.signIn("owner@example.test");
  const ownerTab2Cookie = await app.signIn("owner@example.test");
  const neighborCookie = await app.signIn("neighbor@example.test");
  const otherOrgCookie = await otherOrg.signIn("owner@example.test");

  const ownerApi = await app.rpc({ cookie: ownerCookie });
  const wsA = await ownerApi.createWorkspace("Proyecto A");
  const wsB = await ownerApi.createWorkspace("Proyecto B");

  const createRes = await app.request("/shell/api/chats", {
    method: "POST",
    headers: { cookie: ownerCookie, origin: app.origin, "Content-Type": "application/json" },
    body: JSON.stringify({ workspaceId: wsA.id }),
  });
  assert.equal(createRes.status, 201);
  assert.equal(createRes.headers.get("cache-control"), "private, no-store");
  assert.equal(createRes.headers.get("vary"), "Cookie");
  const { chat } = (await createRes.json()) as { chat: { id: string; workspaceId: string; title: string } };
  assert.equal(chat.workspaceId, wsA.id);

  // First turn + duplicate requestId idempotency
  const turn1 = await app.request(`/shell/api/chats/${chat.id}/messages`, {
    method: "POST",
    headers: { cookie: ownerCookie, origin: app.origin, "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "Primer mensaje", requestId: "req-1" }),
  });
  assert.equal(turn1.status, 200);
  await turn1.text();
  assert.equal(model.calls.length, 1);

  const dupSame = await app.request(`/shell/api/chats/${chat.id}/messages`, {
    method: "POST",
    headers: { cookie: ownerCookie, origin: app.origin, "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "Primer mensaje", requestId: "req-1" }),
  });
  assert.equal(dupSame.status, 200);
  assert.match(await dupSame.text(), /"delta":"Hola desde el modelo local\."/);
  assert.equal(model.calls.length, 1);

  const dupDiff = await app.request(`/shell/api/chats/${chat.id}/messages`, {
    method: "POST",
    headers: { cookie: ownerCookie, origin: app.origin, "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "Otro texto", requestId: "req-1" }),
  });
  assert.equal(dupDiff.status, 409);
  assert.equal(model.calls.length, 1);

  // Second turn reconstructs history from saved store
  const turn2 = await app.request(`/shell/api/chats/${chat.id}/messages`, {
    method: "POST",
    headers: { cookie: ownerCookie, origin: app.origin, "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "Segundo mensaje", requestId: "req-2" }),
  });
  assert.equal(turn2.status, 200);
  await turn2.text();
  assert.equal(model.calls.length, 2);
  assert.deepEqual(model.calls[1]?.messages, [
    {
      role: "system",
      content:
        "Responde en español. Si la persona pide una app o describe algo que quiere registrar o seguir, como una lista de tareas, un formulario de registro o un seguimiento de solicitudes, llama a proposeApp para proponer un borrador.",
    },
    { role: "user", content: "Primer mensaje" },
    { role: "assistant", content: "Hola desde el modelo local." },
    { role: "user", content: "Segundo mensaje" },
  ]);

  // Two tabs (even different sessions of same owner) cannot commit competing replies
  const abort = new AbortController();
  const slowRes = await app.request(`/shell/api/chats/${chat.id}/messages`, {
    method: "POST",
    headers: { cookie: ownerCookie, origin: app.origin, "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "Respuesta lenta", requestId: "req-3" }),
    signal: abort.signal,
  });
  const reader = slowRes.body?.getReader();
  assert.ok(reader);
  let partialOut = "";
  while (!partialOut.includes('"delta":"Hola desde "')) {
    const chunk = await reader.read();
    partialOut += Buffer.from(chunk.value ?? []).toString();
  }
  const competing = await app.request(`/shell/api/chats/${chat.id}/messages`, {
    method: "POST",
    headers: { cookie: ownerTab2Cookie, origin: app.origin, "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "Competidor", requestId: "req-4" }),
  });
  assert.equal(competing.status, 409);
  assert.equal(model.calls.length, 3);
  abort.abort();
  for (let i = 0; i < 100 && model.disconnected < 1; i++) await setTimeout(10);

  // Cancelled turn is visible and recorded with partial text
  const afterCancel = await app.request(`/shell/api/chats/${chat.id}`, { headers: { cookie: ownerCookie } });
  assert.equal(afterCancel.status, 200);
  const cancelDetail = (await afterCancel.json()) as {
    chat: { title: string };
    turns: { requestId: string; state: string; assistantMessage: string | null }[];
  };
  assert.equal(cancelDetail.chat.title, "Primer mensaje");
  assert.equal(cancelDetail.turns.at(-1)?.requestId, "req-3");
  assert.equal(cancelDetail.turns.at(-1)?.state, "cancelled");
  assert.equal(cancelDetail.turns.at(-1)?.assistantMessage, "Hola desde ");

  // Simulate an in-flight turn left behind by a crash; restart marks it interrupted without replaying
  const db = new DatabaseSync(app.db);
  db.prepare(
    `INSERT INTO chat_turn
       (org_id, chat_id, sequence, id, request_id, state, user_message, assistant_message, created_at, updated_at)
     SELECT org_id, id, 4, 'turn-crash', 'req-crash', 'streaming', 'Pregunta interrumpida', NULL, updated_at, updated_at
     FROM chat WHERE id = ?`,
  ).run(chat.id);
  db.close();
  const callsBeforeRestart = model.calls.length;
  await app.restart();
  assert.equal(model.calls.length, callsBeforeRestart);

  const afterRestart = await app.request(`/shell/api/chats/${chat.id}`, { headers: { cookie: ownerCookie } });
  assert.equal(afterRestart.status, 200);
  const restartDetail = (await afterRestart.json()) as {
    turns: { requestId: string; state: string }[];
  };
  assert.equal(restartDetail.turns.at(-1)?.requestId, "req-crash");
  assert.equal(restartDetail.turns.at(-1)?.state, "interrupted");

  // Workspace filtering
  const listA = await app.request(`/shell/api/chats?workspaceId=${wsA.id}`, { headers: { cookie: ownerCookie } });
  const listB = await app.request(`/shell/api/chats?workspaceId=${wsB.id}`, { headers: { cookie: ownerCookie } });
  assert.equal(((await listA.json()) as { chats: unknown[] }).chats.length, 1);
  assert.equal(((await listB.json()) as { chats: unknown[] }).chats.length, 0);

  // Cross-user and cross-org denial on reads, mutations, and sends
  for (const [label, target, foreignCookie] of [
    ["another user", app, neighborCookie],
    ["another org", otherOrg, otherOrgCookie],
  ] as const) {
    assert.equal(
      (await target.request(`/shell/api/chats/${chat.id}`, { headers: { cookie: foreignCookie } })).status,
      404,
      `${label}: GET chat`,
    );
    assert.equal(
      (
        await target.request(`/shell/api/chats/${chat.id}`, {
          method: "PATCH",
          headers: { cookie: foreignCookie, origin: target.origin, "Content-Type": "application/json" },
          body: JSON.stringify({ title: "Secuestrado" }),
        })
      ).status,
      404,
      `${label}: PATCH chat`,
    );
    assert.equal(
      (
        await target.request(`/shell/api/chats/${chat.id}`, {
          method: "DELETE",
          headers: { cookie: foreignCookie, origin: target.origin },
        })
      ).status,
      404,
      `${label}: DELETE chat`,
    );
    assert.equal(
      (
        await target.request(`/shell/api/chats/${chat.id}/messages`, {
          method: "POST",
          headers: { cookie: foreignCookie, origin: target.origin, "Content-Type": "application/json" },
          body: JSON.stringify({ prompt: "Intruso", requestId: `intruder-${label}` }),
        })
      ).status,
      404,
      `${label}: POST message`,
    );
    assert.equal(
      (
        await target.request("/shell/api/chats", {
          method: "POST",
          headers: { cookie: foreignCookie, origin: target.origin, "Content-Type": "application/json" },
          body: JSON.stringify({ workspaceId: wsA.id }),
        })
      ).status,
      404,
      `${label}: POST chat in foreign workspace`,
    );
    assert.equal(
      (await target.request(`/shell/api/chats?workspaceId=${wsA.id}`, { headers: { cookie: foreignCookie } })).status,
      404,
      `${label}: GET chats in foreign workspace`,
    );
  }
  assert.equal(model.calls.length, callsBeforeRestart);

  // Control: owner succeeds on rename and delete
  const renamed = await app.request(`/shell/api/chats/${chat.id}`, {
    method: "PATCH",
    headers: { cookie: ownerCookie, origin: app.origin, "Content-Type": "application/json" },
    body: JSON.stringify({ title: "Conversación guardada" }),
  });
  assert.equal(renamed.status, 200);
  assert.equal(((await renamed.json()) as { chat: { title: string } }).chat.title, "Conversación guardada");

  const deleted = await app.request(`/shell/api/chats/${chat.id}`, {
    method: "DELETE",
    headers: { cookie: ownerCookie, origin: app.origin },
  });
  assert.equal(deleted.status, 204);
  assert.equal((await app.request(`/shell/api/chats/${chat.id}`, { headers: { cookie: ownerCookie } })).status, 404);
});

test("Shell only exposes draft capability to a signed-in user and defaults it off", async (t) => {
  const issuer = await startIssuer();
  t.after(issuer.close);
  const app = await kernel(t, issuer.issuer);
  assert.equal((await app.request("/shell/api/workspaces")).status, 401);
  const cookie = await app.signIn("member@example.test");
  const response = await app.request("/shell/api/workspaces", { headers: { cookie } });
  assert.equal(response.status, 200);
  assert.equal(((await response.json()) as { appDraftEnabled: boolean }).appDraftEnabled, false);
});

test("Agentes lists the org's profiles and an org admin turns one off over RPC", async (t) => {
  const issuer = await startIssuer();
  t.after(issuer.close);
  const app = await kernel(t, issuer.issuer);
  assert.equal((await app.request("/shell/api/agents")).status, 401);
  const adminCookie = await app.signIn(adminEmail);
  const memberCookie = await app.signIn("member@example.test");
  const listed = async () => {
    const response = await app.request("/shell/api/agents", { headers: { cookie: memberCookie } });
    assert.equal(response.status, 200);
    return ((await response.json()) as { agents: { id: string }[] }).agents.map(({ id }) => id);
  };
  assert.deepEqual(await listed(), ["asistente", "fuentes", "listas"]);
  assert.equal(await (await app.rpc({ cookie: memberCookie })).admin(), null);
  const admin = await (await app.rpc({ cookie: adminCookie })).admin();
  assert.ok(admin);
  assert.deepEqual(await admin.setAgentProfile("listas", false), { id: "listas", enabled: false });
  assert.deepEqual(await listed(), ["asistente", "fuentes"]);
  const [event] = await admin.listAudit({ kind: "admin.agent_profile" });
  assert.deepEqual(event?.detail, { id: "listas", enabled: false });
  await assert.rejects(async () => admin.setAgentProfile("desconocido", false), /Agente o estado no válido/);
});

test("a chat started from a profile follows its guidance and tools, and a turned-off profile refuses new turns", async (t) => {
  const issuer = await startIssuer();
  t.after(issuer.close);
  const model = await startModelFixture({ first: 1, second: 1 });
  t.after(model.close);
  const app = await kernel(t, issuer.issuer, 3600, undefined, model.endpoint);
  const adminCookie = await app.signIn(adminEmail);
  const cookie = await app.signIn("member@example.test");
  const send = (path: string, body: unknown) =>
    app.request(path, {
      method: "POST",
      headers: { cookie, origin: app.origin, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const create = async (body: object) => {
    const response = await send("/shell/api/chats", body);
    assert.equal(response.status, 201);
    return ((await response.json()) as { chat: { id: string } }).chat.id;
  };
  const turn = async (chatId: string, prompt: string) => {
    const response = await send(`/shell/api/chats/${chatId}/messages`, { prompt, requestId: prompt });
    const text = await response.text();
    return { status: response.status, text, call: response.ok ? model.calls.at(-1) : undefined };
  };
  const detail = async (chatId: string) => {
    const response = await app.request(`/shell/api/chats/${chatId}`, { headers: { cookie } });
    assert.equal(response.status, 200);
    return (await response.json()) as { agent: unknown; turns: unknown[] };
  };
  const tools = (call: (typeof model.calls)[number] | undefined) => call?.tools?.map(({ function: f }) => f.name);

  assert.equal((await send("/shell/api/chats", { agentProfileId: "desconocido" })).status, 404);
  assert.equal((await send("/shell/api/chats", { agentProfileId: "Listas!" })).status, 400);
  const listas = await create({ agentProfileId: "listas" });
  const fuentes = await create({ agentProfileId: "fuentes" });
  const plain = await create({});
  const listed = await detail(listas);
  assert.deepEqual(listed.agent, {
    name: "Listas de tareas",
    starters: [
      "Organiza una mudanza",
      "Prepara la llegada de una persona nueva al equipo",
      "Planifica un viaje de trabajo",
    ],
    sources: [],
    unavailableSources: 0,
    enabled: true,
  });
  assert.equal(JSON.stringify(listed).includes("convertir un objetivo"), false, "instructions stay on the server");
  assert.equal((await detail(plain)).agent, null);

  const guided = await turn(listas, "Hola");
  assert.match(guided.text, /con las indicaciones del agente/);
  assert.match(
    String(guided.call?.messages[0]?.content),
    /^Responde en español\. .*proposeApp.*\n\n<indicaciones_de_tarea>\nAyuda a la persona/s,
  );
  assert.deepEqual(tools(guided.call), ["displayUi", "proposeApp"]);
  const narrowed = await turn(fuentes, "Hola");
  assert.equal(tools(narrowed.call), undefined, "fuentes lists no plain-turn tool");
  const control = await turn(plain, "Hola");
  assert.match(control.text, /"delta":"el modelo local\."/);
  assert.equal(
    control.call?.messages[0]?.content,
    "Responde en español. Si la persona pide una app o describe algo que quiere registrar o seguir, como una lista de tareas, un formulario de registro o un seguimiento de solicitudes, llama a proposeApp para proponer un borrador.",
  );
  assert.deepEqual(tools(control.call), ["displayUi", "proposeApp"]);

  const admin = await (await app.rpc({ cookie: adminCookie })).admin();
  assert.ok(admin);
  await admin.setAgentProfile("listas", false);
  const calls = model.calls.length;
  const refused = await turn(listas, "Sigue");
  assert.deepEqual([refused.status, JSON.parse(refused.text)], [403, { error: "Este agente fue desactivado." }]);
  assert.equal(model.calls.length, calls);
  const history = await detail(listas);
  assert.equal(history.turns.length, 1);
  assert.equal((history.agent as { enabled: boolean }).enabled, false);
  assert.equal((await send("/shell/api/chats", { agentProfileId: "listas" })).status, 404);
  assert.equal((await turn(plain, "Sigue")).status, 200, "control");
  await admin.setAgentProfile("listas", true);
  assert.equal((await turn(listas, "Sigue")).status, 200);

  const broken = await create({ agentProfileId: "listas" });
  assert.equal((await turn(broken, "Primera")).status, 200);
  {
    using db = new DatabaseSync(app.db);
    db.prepare("UPDATE chat SET agent_profile = '{}' WHERE id = ?").run(broken);
  }
  const unreadable = await detail(broken);
  assert.equal(unreadable.turns.length, 1, "history stays readable");
  assert.equal((unreadable.agent as { enabled: boolean }).enabled, false);
  const before = model.calls.length;
  const malformed = await turn(broken, "Segunda");
  assert.deepEqual([malformed.status, JSON.parse(malformed.text)], [403, { error: "Este agente fue desactivado." }]);
  assert.equal(model.calls.length, before);
  assert.equal((await turn(plain, "Otra")).status, 200, "control");
});

test("a profile hint is preselected only in the chat's workspace where the person holds it", async (t) => {
  const issuer = await startIssuer();
  t.after(issuer.close);
  const dir = mkdtempSync(join(homedir(), ".agos-hint-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const profiles = join(dir, "profiles");
  mkdirSync(profiles);
  writeFileSync(
    join(profiles, "inventario.json"),
    JSON.stringify({
      id: "inventario",
      version: 1,
      name: "Inventario",
      summary: "Responde sobre el inventario de la bodega.",
      instructions: "Cita la fuente de cada dato.",
      tools: ["readApprovedSources"],
      sources: ["north"],
      starters: ["¿Cuántas cajas quedan?"],
      appStarters: [],
    }),
  );
  const policyFile = join(dir, "sources.json");
  writeFileSync(policyFile, "[]");
  const app = await kernel(t, issuer.issuer, 3600, undefined, undefined, undefined, undefined, {
    AGOS_AGENT_PROFILES_DIR: profiles,
    AGOS_MCP_POLICY_FILE: policyFile,
    AGOS_MCP_CREDENTIAL_TEST: "fixture-secret",
  });
  const cookie = await app.signIn("member@example.test");
  const create = async (body: object) => {
    const response = await app.request("/shell/api/chats", {
      method: "POST",
      headers: { cookie, origin: app.origin, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 201);
    return ((await response.json()) as { chat: { id: string; workspaceId: string } }).chat;
  };
  const agent = async (chatId: string) => {
    const response = await app.request(`/shell/api/chats/${chatId}`, { headers: { cookie } });
    assert.equal(response.status, 200);
    return ((await response.json()) as { agent: { sources: string[]; unavailableSources: number } }).agent;
  };
  const personal = await create({ agentProfileId: "inventario" });
  const bodega = await (await app.rpc({ cookie })).createWorkspace("Bodega");
  assert.notEqual(personal.workspaceId, bodega.id);
  const granted = await create({ workspaceId: bodega.id, agentProfileId: "inventario" });
  {
    using db = new DatabaseSync(app.db);
    const member = db.prepare("SELECT org_id AS org, id FROM user WHERE email = ?").get("member@example.test");
    assert.ok(member);
    writeFileSync(
      policyFile,
      JSON.stringify([
        {
          id: "north",
          label: "Norte",
          endpoint: "https://north.example/mcp",
          method: "read_inventory",
          credentialEnv: "AGOS_MCP_CREDENTIAL_TEST",
          grants: [{ orgId: member.org, workspaceId: bodega.id, userId: member.id }],
        },
      ]),
    );
  }
  assert.deepEqual(
    [await agent(granted.id), await agent(personal.id)].map(({ sources, unavailableSources }) => ({
      sources,
      unavailableSources,
    })),
    [
      { sources: ["north"], unavailableSources: 0 },
      { sources: [], unavailableSources: 1 },
    ],
  );
});

test("admin policy respects environment bounds and role changes take effect on open sockets", async (t) => {
  const issuer = await startIssuer();
  t.after(() => issuer.close());
  const app = await kernel(t, issuer.issuer);
  const adminApi = await app.rpc({ cookie: await app.signIn(adminEmail) });
  const memberApi = await app.rpc({ cookie: await app.signIn("member@example.test") });
  const admin = await adminApi.admin();
  assert.ok(admin);
  const [owner, member] = await Promise.all([adminApi.whoAmI(), memberApi.whoAmI()]);
  assert.equal((await admin.listUsers()).length, 2);
  await assert.rejects(async () => admin.setRole(owner.id, "member"), /último administrador/);
  for (const name of ["AGOS_OIDC_ISSUER", "AGOS_MAX_WORKSPACE_PROCESSES", "AGOS_MIN_AUDIT_RETENTION_DAYS"]) {
    await assert.rejects(async () => admin.setLimit(name, 1), /Límite no válido/);
  }
  await assert.rejects(async () => admin.setLimit("memoryBytes", 134_217_729), /fuera de los límites/);
  await assert.rejects(async () => admin.setLimit("workspaceProcesses", 3), /fuera de los límites/);
  await assert.rejects(async () => admin.setRetention(9), /fuera de los límites/);
  assert.deepEqual(await admin.setLimit("memoryBytes", 100_000_000), { name: "memoryBytes", value: 100_000_000 });
  await admin.setLimit("workspaceProcesses", 1);
  await admin.setRetention(10);
  const workspace = await memberApi.createWorkspace("Taller");
  const bundle = await memberApi.uploadBundle("main.js", [{ path: "main.js", bytes: Uint8Array.of(1) }]);
  const appInfo = await memberApi.createApp("Notas", workspace.id, bundle.id, "container");
  if (!live) {
    const process = await memberApi.startApp(appInfo.id);
    await assert.rejects(async () => memberApi.startApp(appInfo.id), /Límite de procesos del workspace/);
    await memberApi.stopProcess(process.id);
  }
  await admin.setLimit("workspaceBundleBytes", 1);
  await assert.rejects(
    async () => memberApi.uploadBundle("main.js", [{ path: "main.js", bytes: Uint8Array.of(1, 2) }], workspace.id),
    /Límite de bytes/,
  );
  const bigger = await memberApi.uploadBundle("main.js", [{ path: "main.js", bytes: Uint8Array.of(1, 2) }]);
  await assert.rejects(
    async () => memberApi.createApp("Grande", workspace.id, bigger.id, "container"),
    /Límite de bytes/,
  );
  await admin.setRole(member.id, "admin");
  const newAdmin = await memberApi.admin();
  assert.ok(newAdmin);
  const roles = await newAdmin.listAudit({ actor: owner.id, kind: "admin.role", since: "2000-01-01T00:00:00Z" });
  assert.equal(roles.length, 1);
  assert.deepEqual(roles[0]?.detail, { role: "admin" });
  assert.deepEqual(await newAdmin.listAudit({ kind: "admin.role", until: "2000-01-01T00:00:00Z" }), []);
  await newAdmin.setRole(owner.id, "member");
  await assert.rejects(async () => admin.setRetention(11), /no está disponible/);
  await assert.rejects(async () => adminApi.verifyAudit(), /no está disponible/);
  const signedInAgain = await app.rpc({ cookie: await app.signIn(adminEmail) });
  assert.equal((await signedInAgain.whoAmI()).role, "member");
  assert.equal((await memberApi.whoAmI()).role, "admin");
});

test("admin CLI scenario: policy, observations, retention, checkpoint and tamper detection", {
  skip: !adminLive,
  timeout: 90_000,
}, async (t) => {
  const issuer = await startIssuer();
  t.after(issuer.close);
  const app = await kernel(t, issuer.issuer);
  using db = new DatabaseSync(app.db);
  const seed = db.prepare("SELECT org_id, subject_id FROM audit_event WHERE sequence = 1").get();
  assert.ok(seed);
  const at = "2000-01-01T00:00:00.000Z";
  const head = hash(
    JSON.stringify({
      orgId: seed.org_id,
      sequence: 1,
      at,
      kind: "org.create",
      subjectId: seed.subject_id,
      previousHash: null,
    }),
  );
  db.prepare("UPDATE audit_event SET at = ?, hash = ? WHERE sequence = 1").run(at, head);
  console.log("Preparación: primer evento válido fechado en 2000.");

  const browser = await app.rpc({ cookie: await app.signIn(adminEmail) });
  const operator = await browser.whoAmI();
  const member = await (await app.rpc({ cookie: await app.signIn("member@example.test") })).whoAmI();
  const { token } = await browser.createApiToken("escenario", 120);
  async function agos(args: string[], error?: RegExp) {
    console.log(`$ agos ${args.join(" ")}`);
    const run = exec(process.execPath, [new URL("../../cli/src/agos.ts", import.meta.url).pathname, ...args], {
      cwd: new URL("../../conformance/", import.meta.url),
      env: { ...process.env, AGOS_URL: app.origin, AGOS_API_TOKEN: token, AGOS_DEV_OIDC_HTTP: "1" },
    });
    if (error) {
      await assert.rejects(run, (failure: { code: number; stderr: string }) => {
        console.log(`salida ${failure.code}: ${failure.stderr.trim()}`);
        return failure.code === 1 && error.test(failure.stderr);
      });
      return undefined;
    }
    const { stdout } = await run;
    console.log(stdout.trim());
    return JSON.parse(stdout);
  }
  const users = await agos(["admin", "users"]);
  assert.equal(users.length, 2);
  await agos(["admin", "role", operator.id, "member"], /último administrador/);
  assert.equal((await agos(["admin", "role", member.id, "admin"])).role, "admin");
  assert.equal((await agos(["admin", "role", member.id, "member"])).role, "member");
  await agos(["admin", "limit", "memoryBytes", "268435456"], /límites del entorno/);
  await agos(["admin", "limit", "memoryBytes", "100000000"]);
  await agos(["admin", "limit", "workspaceProcesses", "1"]);
  await agos(["admin", "limit", "workspaceBundleBytes", "1024"]);
  await agos(["admin", "retention", "9"], /límites del entorno/);
  await agos(["admin", "retention", "10"]);

  const workspace = await agos(["workspace", "create", "Auditoría"]);
  const bundle = await agos(["bundle", "upload", "--workspace", workspace.id, "sqlite-app.js"]);
  const guest = await agos(["app", "create", "Lectura", workspace.id, bundle.id, "container"]);
  const resource = await agos(["resource", "create", workspace.id, "sqlite"]);
  const grant = await agos(["grant", "create", guest.id, resource.id, "DB", "query"]);
  const running = await agos(["app", "start", guest.id]);
  await agos(["app", "start", guest.id], /Límite de procesos/);
  await agos(["admin", "resource-type", "sqlite", "off"]);
  await agos(["grant", "create", guest.id, resource.id, "NEW", "query"], /desactivado/);
  const read = ["app", "invoke", running.id, "sql", '["query","SELECT 1 AS n"]'];
  assert.deepEqual(await agos(read), { status: "error", code: "resource_disabled" });
  await agos(["admin", "resource-type", "sqlite", "on"]);
  assert.deepEqual(await agos(read), { status: "done", value: [{ n: 1 }] });
  const [observation] = await agos(["observations", "list"]);
  assert.deepEqual(
    [observation.processId, observation.grantId, observation.resourceId],
    [running.id, grant.id, resource.id],
  );
  assert.deepEqual(await agos(["observations", "list", "--after", String(observation.sequence), "--limit", "1"]), []);
  await agos(["app", "stop", running.id]);

  assert.deepEqual(await agos(["audit", "prune"]), { removed: 1 });
  const events = await agos([
    "audit",
    "list",
    "--actor",
    operator.id,
    "--kind",
    "admin.audit_prune",
    "--since",
    "2000-01-01T00:00:00Z",
  ]);
  assert.equal(events.length, 1);
  const checkpoint = await agos(["audit", "checkpoint"]);
  const outside = mkdtempSync(join(homedir(), ".agos-outside-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const file = join(outside, "checkpoint.json");
  writeFileSync(file, JSON.stringify(checkpoint), { mode: 0o600 });
  assert.deepEqual(await agos(["audit", "verify"]), { verified: checkpoint.sequence - 1 });
  assert.deepEqual(await agos(["audit", "verify", "--checkpoint", file]), { verified: checkpoint.sequence - 1 });

  const changed = checkpoint.sequence - 1;
  assert.equal(db.prepare("UPDATE audit_event SET subject_id = 'alterado' WHERE sequence = ?").run(changed).changes, 1);
  console.log(`Preparación: se cambió el evento almacenado ${changed} sin recalcular el hash.`);
  await agos(["audit", "verify"], new RegExp(`no válido: ${changed}`));
  await agos(["audit", "verify", "--checkpoint", file], new RegExp(`no válido: ${changed}`));
});

test("OIDC signs in an admin and a member, and checks cookie Origin on WebSocket and logout", {
  timeout: 25_000,
}, async (t) => {
  const issuer = await startIssuer();
  t.after(issuer.close);
  const app = await kernel(t, issuer.issuer);
  const adminCookie = await app.signIn(adminEmail);
  const memberCookie = await app.signIn("member@example.test");
  const adminApi = await app.rpc({ cookie: adminCookie });
  const memberApi = await app.rpc({ cookie: memberCookie });
  const admin = await adminApi.whoAmI();
  const member = await memberApi.whoAmI();
  assert.equal(admin.role, "admin");
  assert.equal(member.role, "member");
  assert.notEqual(member.id, admin.id);
  assert.equal(member.orgId, admin.orgId);
  const adminObject = await adminApi.admin();
  assert.ok(adminObject);
  assert.equal(await memberApi.admin(), null);
  await assert.rejects(async () => memberApi.listAudit(), /no está disponible/);

  await t.test("valid session: WebSocket 403 for another Origin, accepted for the allowed Origin", async () => {
    await assert.rejects(app.rpc({ cookie: memberCookie, origin: "https://other.example.test" }), /403/);
    assert.equal((await memberApi.whoAmI()).id, member.id);
  });
  await t.test("valid session: logout 403 for missing or foreign Origin, 204 for allowed Origin", async () => {
    for (const extra of [{}, { origin: "https://other.example.test" }]) {
      assert.equal(
        (await app.request("/auth/logout", { method: "POST", headers: { cookie: memberCookie, ...extra } })).status,
        403,
      );
      assert.equal((await memberApi.whoAmI()).id, member.id);
    }
    assert.equal(
      (await app.request("/auth/logout", { method: "POST", headers: { cookie: memberCookie, origin: app.origin } }))
        .status,
      204,
    );
    await assert.rejects(app.rpc({ cookie: memberCookie }), /401/);
    await assert.rejects(async () => memberApi.whoAmI(), /ya no es válido/);
  });

  const faults: BadClaim[] = ["issuer", "audience", "expiration", "signature", "nonce", "email"];
  for (const fault of faults) {
    await t.test(`sign-in 401 for invalid ${fault}`, async () => {
      const { callback, attempt } = await app.begin("member@example.test");
      issuer.fault(fault);
      try {
        const denied = await app.request(callback.href, { headers: { cookie: attempt } });
        assert.equal(denied.status, 401);
        assert.ok(denied.headers.getSetCookie().every((value) => !value.startsWith("agos_session=")));
      } finally {
        issuer.fault(undefined);
      }
    });
  }
  await t.test("sign-in 401 for wrong state or browser; anonymous refusals don't hide known users", async () => {
    const old = await app.begin("member@example.test");
    const { callback, attempt } = await app.begin("member@example.test");
    assert.equal((await app.request(callback.href)).status, 401);
    assert.equal((await app.request(old.callback.href, { headers: { cookie: attempt } })).status, 401);
    assert.equal((await app.request(old.callback.href, { headers: { cookie: attempt } })).status, 401);
    issuer.fault("email");
    try {
      assert.equal((await app.request(callback.href, { headers: { cookie: attempt } })).status, 401);
    } finally {
      issuer.fault(undefined);
    }
    const refusals = (await adminObject.listAudit()).filter((event) => event.kind === "auth.refused").slice(-2);
    assert.deepEqual(
      refusals.map((event) => event.actorId),
      ["anonymous", member.id],
    );
    assert.equal(refusals[0]?.subjectId, refusals[1]?.subjectId);
  });
  const events = await adminObject.listAudit();
  assert.deepEqual(
    events.filter((event) => event.kind === "auth.sign_in").map((event) => event.actorId),
    [admin.id, member.id],
  );
  assert.deepEqual(
    events.filter((event) => event.kind === "auth.sign_out").map((event) => event.actorId),
    [member.id],
  );
  assert.deepEqual(
    events.filter((event) => event.kind === "auth.refused").map((event) => event.actorId),
    ["anonymous", "anonymous", "anonymous", "anonymous", "anonymous", member.id, "anonymous", member.id],
  );
  for (const { hash: digest, ...event } of events.map((event) => JSON.parse(JSON.stringify(event)))) {
    assert.equal(digest, hash(JSON.stringify(event)));
  }
});

test("abandoned sign-ins do not block new sign-ins; tampered cookies and replay fail", {
  timeout: 25_000,
}, async (t) => {
  const issuer = await startIssuer();
  t.after(issuer.close);
  const app = await kernel(t, issuer.issuer);
  const { callback, attempt } = await app.begin("member@example.test");
  for (let i = 0; i < 270; i++) assert.equal((await app.request("/auth/login")).status, 303);
  assert.ok(await app.signIn("new@example.test"));
  const tampered = attempt.replace(/\.[^.]+$/, ".AAAAAAAAAAAAAAAAAAAAAA");
  assert.notEqual(tampered, attempt);
  assert.equal((await app.request(callback.href, { headers: { cookie: tampered } })).status, 401);
  assert.equal((await app.request(callback.href, { headers: { cookie: attempt } })).status, 200);
  assert.equal((await app.request(callback.href, { headers: { cookie: attempt } })).status, 401);
});

test("CLI bearer tokens are named, hashed, expiring and revocable; sessions expire on open sockets", {
  timeout: 25_000,
}, async (t) => {
  const issuer = await startIssuer();
  t.after(issuer.close);
  const app = await kernel(t, issuer.issuer, 3);
  const cookie = await app.signIn(adminEmail);
  const api = await app.rpc({ cookie });
  const user = await api.whoAmI();
  const admin = await api.admin();
  assert.ok(admin);
  const token = await api.createApiToken("terminal", 60);
  const cli = (...args: string[]) =>
    exec(process.execPath, [new URL("../../cli/src/agos.ts", import.meta.url).pathname, ...args], {
      env: { ...process.env, AGOS_URL: app.origin, AGOS_API_TOKEN: token.token, AGOS_DEV_OIDC_HTTP: "1" },
    });
  const { stdout } = await cli("identity", "show");
  assert.deepEqual(JSON.parse(stdout), JSON.parse(JSON.stringify(user)));
  const bearer = await app.rpc({ token: token.token });
  await assert.rejects(async () => bearer.createApiToken("second token", 60), /navegador/);
  assert.deepEqual(
    (await bearer.listApiTokens()).map((item) => item.name),
    ["terminal"],
  );
  const short = await api.createApiToken("short", 1);
  const shortSocket = await app.rpc({ token: short.token });
  using db = new DatabaseSync(app.db, { readOnly: true });
  const stored = db.prepare("SELECT hash FROM api_token WHERE id = ?").get(token.id);
  assert.ok(stored?.hash === hash(token.token));
  const secret = cookie.slice(cookie.indexOf("=") + 1);
  assert.ok(db.prepare("SELECT hash FROM session WHERE user_id = ?").get(user.id)?.hash === hash(secret));
  const { stdout: revoked } = await cli("token", "revoke", token.id);
  assert.equal(JSON.parse(revoked).name, "terminal");
  await assert.rejects(app.rpc({ token: token.token }), /401/);
  await assert.rejects(async () => bearer.whoAmI(), /ya no es válido/);
  await setTimeout(3100);
  await assert.rejects(app.rpc({ token: short.token }), /401/);
  await assert.rejects(async () => shortSocket.whoAmI(), /ya no es válido/);
  await assert.rejects(app.rpc({ cookie }), /401/);
  await assert.rejects(async () => api.whoAmI(), /ya no es válido/);
  await assert.rejects(async () => admin.listAudit(), /ya no es válido/);
  const audit = await (await app.rpc({ cookie: await app.signIn(adminEmail) })).listAudit();
  assert.ok(
    audit.some(
      (event) => event.kind === "api_token.create" && event.subjectId === token.id && event.actorId === user.id,
    ),
  );
  assert.ok(
    audit.some(
      (event) => event.kind === "api_token.revoke" && event.subjectId === token.id && event.actorId === user.id,
    ),
  );
});

test("HTTPS deployments emit host-only Secure HttpOnly browser cookies", { timeout: 25_000 }, async (t) => {
  const issuer = await startIssuer("client_secret_post");
  t.after(issuer.close);
  const origin = "https://agos.example.test";
  const app = await kernel(t, issuer.issuer, 3600, origin);
  const { callback, attempt } = await app.begin(adminEmail);
  assert.equal(callback.origin, origin);
  const result = await app.request(`${callback.pathname}${callback.search}`, { headers: { cookie: attempt } });
  assert.equal(result.status, 200);
  const cookies = result.headers.getSetCookie();
  assert.ok(cookies.some((cookie) => cookie.startsWith("__Host-agos_session=")));
  assert.ok(
    cookies.length === 2 &&
      cookies.every(
        (cookie) =>
          cookie.includes("; Secure") &&
          cookie.includes("; HttpOnly;") &&
          cookie.includes("; Path=/;") &&
          !cookie.includes("Domain="),
      ),
  );
});

async function workspace(api: Api, label: string) {
  const place = await api.createWorkspace(label);
  const bundle = await api.uploadBundle("main.js", [
    {
      path: "main.js",
      bytes: new TextEncoder().encode(
        `export default class App { constructor(env) { this.env = env; } bindings() { return Object.keys(this.env).length; } } // ${label}`,
      ),
    },
  ]);
  const app = await api.createApp(label, place.id, bundle.id, "container");
  const resource = await api.createResource(place.id, "kv");
  const grant = await api.createGrant(app.id, resource.id, "NOTES", ["get"]);
  const process = await api.startApp(app.id);
  const token = await api.createApiToken(label, 60);
  return { place, bundle, app, resource, grant, process, token };
}

test("CLI actions allow the workspace owner and org admin, but not another member", { timeout: 25_000 }, async (t) => {
  const issuer = await startIssuer();
  t.after(issuer.close);
  const app = await kernel(t, issuer.issuer);
  const owner = await app.rpc({ cookie: await app.signIn("owner@example.test") });
  const admin = await app.rpc({ cookie: await app.signIn(adminEmail) });
  const other = await app.rpc({ cookie: await app.signIn("other@example.test") });
  const cliFor = async (api: Api) => {
    const { token } = await api.createApiToken("CLI", 60);
    return async (...args: string[]) => {
      const { stdout } = await exec(
        process.execPath,
        [new URL("../../cli/src/agos.ts", import.meta.url).pathname, ...args],
        {
          env: { ...process.env, AGOS_URL: app.origin, AGOS_API_TOKEN: token, AGOS_DEV_OIDC_HTTP: "1" },
        },
      );
      return JSON.parse(stdout);
    };
  };
  const [ownerCli, adminCli, otherCli] = await Promise.all([cliFor(owner), cliFor(admin), cliFor(other)]);
  const place = await owner.createWorkspace("Taller");
  const bundle = await owner.uploadBundle("main.js", [
    {
      path: "main.js",
      bytes: new TextEncoder().encode(
        "export default class App { constructor(env) { this.env = env; } put(...args) { return this.env.NOTES.put(...args); } get(...args) { return this.env.NOTES.get(...args); } }",
      ),
    },
  ]);
  const notes = await owner.createApp("Notas", place.id, bundle.id, "container");
  const resource = await owner.createResource(place.id, "kv");
  const grant = await ownerCli("grant", "create", notes.id, resource.id, "NOTES", "get,put", "manual");
  assert.equal(grant.approval, "manual");
  const guest = await owner.startApp(notes.id);
  assert.deepEqual(await ownerCli("action", "list", place.id), []);
  const propose = async (key: string) => {
    const result = await owner.invoke(guest.id, "put", [key, 1]);
    assert.ok(result && typeof result === "object" && "pending" in result && typeof result.pending === "string");
    return result.pending;
  };
  const id = await propose("approved");
  const denied = await propose("denied");
  assert.equal(await owner.invoke(guest.id, "get", ["approved"]), null);
  const listed = await ownerCli("action", "list", place.id);
  assert.deepEqual(listed[0], { id, grantId: grant.id, method: "put", args: ["approved", 1], state: "proposed" });
  assert.deepEqual(await adminCli("action", "list", place.id), listed);
  assert.deepEqual(await otherCli("action", "list"), []);
  await assert.rejects(otherCli("action", "list", place.id), /Workspace no disponible/);
  await assert.rejects(otherCli("action", "approve", id), /Acción no disponible/);
  await assert.rejects(otherCli("action", "deny", denied), /Acción no disponible/);
  const approvals = await Promise.all([adminCli("action", "approve", id), ownerCli("action", "approve", id)]);
  assert.ok(approvals.every(({ state }) => state === "applied" || state === "applying"));
  assert.equal((await ownerCli("action", "deny", denied)).state, "denied");
  const adminDenied = await propose("admin-denied");
  assert.equal((await adminCli("action", "deny", adminDenied)).state, "denied");
  const ownerApproved = await propose("owner-approved");
  assert.equal((await ownerCli("action", "approve", ownerApproved)).state, "applied");
  assert.equal(await owner.invoke(guest.id, "get", ["approved"]), 1);
  assert.equal(await owner.invoke(guest.id, "get", ["denied"]), null);
  const events = (await admin.listAudit()).filter(
    ({ kind, subjectId }) => kind === "action.transition" && subjectId === id,
  );
  assert.deepEqual(
    events.map(({ actorId, detail }) => {
      assert.ok(detail && typeof detail === "object" && "to" in detail);
      return [actorId, detail.to];
    }),
    [
      ["kernel", "proposed"],
      [events[1]?.actorId, "approved"],
      ["kernel", "applying"],
      ["kernel", "applied"],
    ],
  );
  assert.ok([(await admin.whoAmI()).id, (await owner.whoAmI()).id].some((actor) => actor === events[1]?.actorId));
});

test("members are scoped to their own IDs in every workspace, bundle, app, resource, grant and process call", {
  timeout: 90_000,
}, async (t) => {
  const issuer = await startIssuer();
  t.after(issuer.close);
  const app = await kernel(t, issuer.issuer);
  const otherOrg = await kernel(t, issuer.issuer);
  const caller = await app.rpc({ cookie: await app.signIn("caller@example.test") });
  const neighbor = await app.rpc({ cookie: await app.signIn("neighbor@example.test") });
  const otherCookie = await otherOrg.signIn("caller@example.test");
  const tenant = await otherOrg.rpc({ cookie: otherCookie });
  await assert.rejects(app.rpc({ cookie: otherCookie }), /401/);
  const mine = await workspace(caller, "Mío");
  const callerId = await caller.whoAmI();
  assert.equal((await neighbor.whoAmI()).orgId, callerId.orgId);
  assert.notEqual((await tenant.whoAmI()).orgId, callerId.orgId);
  for (const [label, owner] of [
    ["another member", neighbor],
    ["another org", tenant],
  ] as const) {
    await t.test(label, async (t) => {
      const theirs = await workspace(owner, label);
      await t.test("workspace and app lists show the owner's rows only", async () => {
        assert.deepEqual(
          (await caller.listWorkspaces()).map((item) => item.id),
          [mine.place.id],
        );
        assert.deepEqual(
          (await caller.listApps()).map((item) => item.id),
          [mine.app.id],
        );
        assert.deepEqual(
          (await owner.listWorkspaces()).map((item) => item.id),
          [theirs.place.id],
        );
        assert.deepEqual(
          (await owner.listApps()).map((item) => item.id),
          [theirs.app.id],
        );
      });
      await t.test("foreign workspace refused for createApp and createResource; owner succeeds", async () => {
        await assert.rejects(
          async () => caller.createApp("test", theirs.place.id, mine.bundle.id, "container"),
          /Workspace no disponible/,
        );
        await assert.rejects(async () => caller.createResource(theirs.place.id, "kv"), /Workspace no disponible/);
        assert.equal(
          (await owner.createApp("test", theirs.place.id, theirs.bundle.id, "container")).workspaceId,
          theirs.place.id,
        );
        assert.equal((await owner.createResource(theirs.place.id, "kv")).workspaceId, theirs.place.id);
      });
      await t.test("foreign bundle refused in own workspace; owner succeeds", async () => {
        await assert.rejects(
          async () => caller.createApp("test", mine.place.id, theirs.bundle.id, "container"),
          /Bundle no disponible/,
        );
        assert.equal(
          (await owner.createApp("test", theirs.place.id, theirs.bundle.id, "container")).bundleId,
          theirs.bundle.id,
        );
      });
      await t.test("foreign app or resource refused for createGrant; owner succeeds", async () => {
        await assert.rejects(
          async () => caller.createGrant(theirs.app.id, mine.resource.id, "EXTRA", ["get"]),
          /App no disponible/,
        );
        await assert.rejects(
          async () => caller.createGrant(mine.app.id, theirs.resource.id, "EXTRA", ["get"]),
          /Recurso no disponible/,
        );
        assert.equal(
          (await owner.createGrant(theirs.app.id, theirs.resource.id, "EXTRA", ["get"])).resourceId,
          theirs.resource.id,
        );
      });
      await t.test("foreign app refused for startApp; owner succeeds", async () => {
        await assert.rejects(async () => caller.startApp(theirs.app.id), /App no disponible/);
        const extra = await owner.startApp(theirs.app.id);
        assert.equal(extra.appId, theirs.app.id);
        await owner.stopProcess(extra.id);
      });
      await t.test("foreign process refused for invoke and stop; owner succeeds", async () => {
        await assert.rejects(async () => caller.invoke(theirs.process.id, "bindings", []), /Proceso no disponible/);
        await assert.rejects(async () => caller.stopProcess(theirs.process.id), /Proceso no disponible/);
        assert.equal(await owner.invoke(theirs.process.id, "bindings", []), 1);
        assert.equal((await owner.stopProcess(theirs.process.id)).id, theirs.process.id);
      });
      await t.test("foreign grant and token refused for revoke; owner succeeds", async () => {
        await assert.rejects(async () => caller.revokeGrant(theirs.grant.id), /Grant no disponible/);
        await assert.rejects(async () => caller.revokeApiToken(theirs.token.id), /Token no disponible/);
        assert.equal((await owner.revokeGrant(theirs.grant.id)).id, theirs.grant.id);
        assert.equal((await owner.revokeApiToken(theirs.token.id)).id, theirs.token.id);
      });
    });
  }
  await caller.stopProcess(mine.process.id);
});
