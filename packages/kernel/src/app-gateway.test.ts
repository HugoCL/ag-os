import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { type AddressInfo, createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { setImmediate, setTimeout as sleep } from "node:timers/promises";
import type { AppId, IdentityApi, JsonValue, ProcessApi, RuntimeDriver, StoreApi } from "@ag-os/protocol";
import { GuestError, GuestMethodNotFound } from "@ag-os/protocol";
import { newWebSocketRpcSession } from "capnweb";
import WebSocket from "ws";
import { appGatewayConfig } from "./app-gateway.ts";
import { identityConfig } from "./oidc.ts";
import { policyBounds } from "./policy.ts";
import { startOrganization } from "./server.ts";
import { Store } from "./store.ts";
import { clientId, clientSecret, startIssuer } from "./test-issuer.ts";

type Api = StoreApi & ProcessApi & IdentityApi;
const NOTES = "https://notes.apps.test";
const OTHER = "https://other.apps.test";
const OWNER = "owner@example.test";
const runs: {
  spawned: number;
  invoked: number;
  /** Makes `list` and `view` try a write first, and records how each attempt ended. */
  tryWriteWhenReading: boolean;
  /** Lets the refusal of that write propagate out of the App, as an App that does not catch it does. */
  propagateRefusal: boolean;
  attempts: string[];
  /** Holds the selected method in flight until it is released. */
  hold: Promise<void> | undefined;
  holdMethod: string;
  holding: number;
  /** Makes the held method fail once it is released, as an App error. */
  failAfterHold: boolean;
  /** The binding that the fake App calls: `NOTES` for the notes App, `ITEMS` for a checklist. */
  binding: string;
} = {
  spawned: 0,
  invoked: 0,
  tryWriteWhenReading: false,
  propagateRefusal: false,
  attempts: [],
  hold: undefined,
  holdMethod: "add",
  holding: 0,
  failAfterHold: false,
  binding: "NOTES",
};

const driver: RuntimeDriver = {
  runtime: "container",
  async spawn(_spec, calls) {
    runs.spawned++;
    const { promise, resolve } = Promise.withResolvers<"stopped">();
    // Like the guest shim, the fake guest calls under the invocation that it is running.
    const current = new AsyncLocalStorage<string>();
    const kv = async (method: string, args: JsonValue[]) => {
      const result = await calls.call(current.getStore() as string, runs.binding, method, args);
      if (result.status !== "done") throw new Error("kv");
      return result.value;
    };
    return {
      exited: promise,
      invoke: (invocation, method, args) =>
        current.run(invocation, async () => {
          // An App without `init`, as the guest shim answers.
          if (method === "init") throw new GuestMethodNotFound();
          runs.invoked++;
          if (runs.tryWriteWhenReading && (method === "view" || method === "list")) {
            const attempt = await calls.call(invocation, runs.binding, "put", ["probe", 1]);
            runs.attempts.push(attempt.status === "error" ? attempt.code : attempt.status);
            if (runs.propagateRefusal && attempt.status === "error")
              throw new GuestError(attempt.code, attempt.message);
          }
          if (method === runs.holdMethod && runs.hold) {
            runs.holding++;
            await runs.hold;
            if (runs.failAfterHold) throw new GuestError("app_error", "falló");
          }
          if (method === "view") return { title: "Lista", items: [] };
          const notes = ((await kv("get", ["notes"])) ?? []) as JsonValue[];
          if (method === "list") return notes;
          await kv("put", ["notes", [...notes, args[0] as JsonValue]]);
          return [...notes, args[0] as JsonValue];
        }),
      stop: async () => resolve("stopped"),
    };
  },
  async shutdown() {},
};

async function freePort() {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

type Reply = { status: number; headers: IncomingHttpHeaders; body: string };
const cookieOf = (reply: Reply, name: string) =>
  (reply.headers["set-cookie"] ?? []).find((value) => value.startsWith(`${name}=`))?.split(";")[0] ?? "";

async function setup(
  t: TestContext,
  {
    alternate,
    checklist = false,
    shellApp = false,
    env: more = {},
  }: { alternate?: string; checklist?: boolean; shellApp?: boolean; env?: NodeJS.ProcessEnv } = {},
) {
  const issuer = await startIssuer();
  const dir = mkdtempSync(join(homedir(), ".agos-gateway-test-"));
  const [port, appPort] = [await freePort(), await freePort()];
  const control = `http://127.0.0.1:${port}`;
  let now = Date.now();
  const env = {
    ...process.env,
    AGOS_DEV_OIDC_HTTP: "1",
    AGOS_OIDC_ISSUER: issuer.issuer,
    AGOS_OIDC_CLIENT_ID: clientId,
    AGOS_OIDC_CLIENT_SECRET: clientSecret,
    AGOS_OIDC_REDIRECT_URI: `${control}/auth/callback`,
    AGOS_ALLOWED_ORIGINS: control,
    AGOS_APP_GATEWAY_PORT: String(appPort),
    AGOS_APP_SESSION_TTL_SECONDS: "600",
    ...more,
  };
  const start = (routes?: string, app?: string) =>
    startOrganization({
      dir,
      port,
      identity: identityConfig(env),
      apps: appGatewayConfig({
        ...env,
        AGOS_APP_ROUTES: routes,
        AGOS_APP_PROVIDERS:
          app && alternate
            ? JSON.stringify([
                {
                  app,
                  id: "alternate",
                  label: "Organización",
                  issuer: alternate,
                  clientId,
                  secretRef: "AGOS_OIDC_CLIENT_SECRET",
                },
              ])
            : undefined,
      }),
      storeOptions: { bounds: policyBounds(env), clock: () => now, limits: checklist ? { workspaceProcesses: 1 } : {} },
      drivers: { container: () => driver },
    });
  let server = await start();
  const sockets: WebSocket[] = [];
  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    await server.close();
    await issuer.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const send = (url: URL, headers: Record<string, string> = {}, method = "GET", body?: string) =>
    new Promise<Reply>((resolve, reject) => {
      const local = url.protocol === "https:" ? new URL(`http://127.0.0.1:${appPort}`) : url;
      const call = httpRequest(
        local,
        { method, path: url.pathname + url.search, headers: { host: url.host, ...headers } },
        (response) => {
          let text = "";
          response.on("data", (chunk) => {
            text += chunk;
          });
          response.on("end", () =>
            resolve({ status: response.statusCode ?? 0, headers: response.headers, body: text }),
          );
        },
      );
      call.on("error", reject);
      call.end(body);
    });
  const app = (
    origin: string,
    path: string,
    cookie = "",
    init: { method?: string; origin?: string; body?: unknown } = {},
  ) =>
    send(
      new URL(path, origin),
      {
        cookie,
        ...(init.origin ? { origin: init.origin } : {}),
        ...(init.body ? { "content-type": "application/json" } : {}),
      },
      init.method,
      init.body ? JSON.stringify(init.body) : undefined,
    );

  /** Signs in at the control origin without an App; the Shell path. */
  async function signIn(email: string) {
    const login = await send(new URL("/auth/login", control));
    const authorization = new URL(login.headers.location ?? "");
    authorization.searchParams.set("test_email", email);
    const callback = new URL((await fetch(authorization, { redirect: "manual" })).headers.get("location") ?? "");
    const done = await send(callback, { cookie: cookieOf(login, "agos_oidc") });
    assert.equal(done.status, 200);
    return cookieOf(done, "agos_session");
  }

  /** Opens an App the way a browser does: App origin, control login, single-use handoff back. */
  async function open(origin: string, email: string, controlCookie = "") {
    const first = await app(origin, "/");
    assert.equal(first.status, 303);
    const login = cookieOf(first, "__Host-agos_app_login");
    const toControl = new URL(first.headers.location ?? "");
    assert.equal(toControl.origin, control);
    let back = await send(toControl, { cookie: controlCookie });
    let session = controlCookie;
    if (new URL(back.headers.location ?? "").origin !== origin) {
      const authorization = new URL(back.headers.location ?? "");
      authorization.searchParams.set("test_email", email);
      const callback = new URL((await fetch(authorization, { redirect: "manual" })).headers.get("location") ?? "");
      back = await send(callback, { cookie: cookieOf(back, "agos_oidc") });
      session = cookieOf(back, "agos_session");
    }
    assert.equal(back.status, 303);
    const handoff = new URL(back.headers.location ?? "");
    assert.equal(handoff.origin, origin);
    const redeemed = await send(handoff, { cookie: login });
    return { redeemed, handoff, login, control: session, cookie: cookieOf(redeemed, "__Host-agos_app") };
  }

  async function rpc(headers: Record<string, string>) {
    const socket = new WebSocket(`${control.replace("http:", "ws:")}/rpc`, { headers });
    sockets.push(socket);
    const [code] = await Promise.race([
      once(socket, "open").then(() => [0]),
      once(socket, "unexpected-response").then(([, response]) => [response.statusCode]),
    ]);
    return code === 0 ? newWebSocketRpcSession<Api>(socket as unknown as globalThis.WebSocket) : (code as number);
  }

  // Deploy two trusted Apps as the owner, then publish them on exact origins.
  const ownerControl = await signIn(OWNER);
  const owner = (await rpc({ cookie: ownerControl, origin: control })) as ReturnType<
    typeof newWebSocketRpcSession<Api>
  >;
  const place = await owner.createWorkspace("Taller");
  const bundle = await owner.uploadBundle("main.js", [
    { path: "main.js", bytes: readFileSync(new URL("./gateway-app.js", import.meta.url)) },
  ]);
  const ids: AppId[] = [];
  for (const name of checklist ? ["Otra"] : ["Notas", "Otra"]) {
    const created = await owner.createApp(name, place.id, bundle.id, "container");
    const resource = await owner.createResource(place.id, "kv");
    await owner.createGrant(created.id, resource.id, "NOTES", ["get", "put"]);
    ids.push(created.id);
  }
  await server.close();
  let shellAppId: AppId | undefined;
  if (checklist) {
    const store = new Store(join(dir, "control.sqlite"));
    try {
      const owner = store.identity.authenticate(
        store.localOrg(),
        issuer.issuer,
        "session",
        ownerControl.slice("agos_session=".length),
      );
      assert.ok(owner);
      const chat = store.chats.createChat(owner, { workspaceId: place.id });
      assert.ok(chat);
      const draft = store.appDrafts.create(owner, chat.id, {
        version: 1,
        kind: "checklist",
        title: "Lista",
        items: ["Tarea"],
      });
      assert.ok(draft);
      const confirmed = store.appDrafts.confirm(owner, draft.draftId);
      assert.ok(typeof confirmed === "object");
      ids.unshift(confirmed.appId);
      if (shellApp) {
        // A checklist that is not published, so that the Shell routes serve it.
        const second = store.appDrafts.create(owner, chat.id, {
          version: 1,
          kind: "checklist",
          title: "Mi lista",
          items: ["Tarea"],
        });
        assert.ok(second);
        const created = store.appDrafts.confirm(owner, second.draftId);
        assert.ok(typeof created === "object");
        shellAppId = created.appId;
      }
    } finally {
      await store.close();
    }
  }
  await assert.rejects(start(`http://127.0.0.1:${appPort + 1}=${ids[0]}`), /host de control/);
  server = await start(`${NOTES}=${ids[0]},${OTHER}=${ids[1]}`, ids[0]);
  assert.ok(server.appAddress);
  return {
    app,
    open,
    signIn,
    rpc,
    send,
    control,
    appId: ids[0],
    shellAppId,
    workspace: place.id,
    db: join(dir, "control.sqlite"),
    advance: (ms: number) => {
      now += ms;
    },
  };
}

test("a published checklist releases its workspace process slot after the last request goes idle", async (t) => {
  const g = await setup(t, { checklist: true });
  const checklist = await g.open(NOTES, OWNER);
  const other = await g.open(OTHER, OWNER);
  const view = () => g.app(NOTES, "/.agos/api/view", checklist.cookie);
  const list = () => g.app(OTHER, "/.agos/api/list", other.cookie);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  assert.equal((await view()).status, 200);
  t.mock.timers.tick(30_000);
  assert.equal((await view()).status, 200);
  t.mock.timers.tick(30_000);
  assert.equal((await list()).status, 502, "the active checklist still holds the only process slot");
  t.mock.timers.tick(30_000);
  await setImmediate();
  assert.equal((await list()).status, 200, "the other App can run once the checklist goes idle");
});

test("the alternate provider opens only the linked owner's App without replacing Shell sign-in", async (t) => {
  const issuer = await startIssuer("client_secret_post");
  t.after(async () => {
    if (available) await issuer.close();
  });
  let available = true;
  const g = await setup(t, { alternate: issuer.issuer });
  const path = `/shell/api/apps/${g.appId}/access`;
  const cookie = await g.signIn(OWNER);
  const shell = (action = "", body?: unknown, login = cookie) =>
    g.send(
      new URL(path + action, g.control),
      {
        cookie: login,
        ...(body === undefined ? {} : { origin: g.control, "content-type": "application/json" }),
      },
      body === undefined ? "GET" : "POST",
      body === undefined ? undefined : JSON.stringify(body),
    );
  const provider = { provider: "alternate" };
  assert.deepEqual(JSON.parse((await shell()).body), {
    origin: NOTES,
    alternate: false,
    active: null,
    providers: [{ id: "alternate", label: "Organización", linked: false }],
  });
  assert.equal((await shell("/activate", provider)).status, 409);
  assert.equal((await shell("/link", { ...provider, issuer: issuer.issuer, binding: randomUUID() })).status, 400);
  assert.equal((await shell("", undefined, await g.signIn("other@example.test"))).status, 404);
  const baseline = await g.open(NOTES, OWNER);
  const otherApp = await g.open(OTHER, OWNER);
  const binding = randomUUID();
  const link = await shell("/link", { ...provider, binding });
  assert.equal(link.status, 200);
  const location = new URL(JSON.parse(link.body).location);
  assert.equal(location.origin, NOTES);
  assert.equal((await g.app(OTHER, location.pathname + location.search)).status, 403);
  const authorize = await g.send(location);
  assert.equal(authorize.status, 303);
  assert.equal((await g.send(location)).status, 403, "the start code was spent");

  const finish = async (login: Reply, subject: string) => {
    const url = new URL(login.headers.location ?? "");
    assert.equal(url.origin, issuer.issuer);
    url.searchParams.set("test_email", OWNER);
    url.searchParams.set("test_subject", subject);
    const callback = new URL((await fetch(url, { redirect: "manual" })).headers.get("location") ?? "");
    return { callback, request: () => g.send(callback, { cookie: cookieOf(login, "__Host-agos_app_oidc") }) };
  };
  const linked = await (await finish(authorize, "verified-owner")).request();
  assert.equal(linked.status, 303);
  const back = new URL(linked.headers.location ?? "");
  assert.equal(back.origin, g.control);
  const code = new URLSearchParams(back.hash.slice(1)).get("link");
  assert.ok(code);
  assert.equal((await shell("/complete", { code, binding: randomUUID() })).status, 409);
  assert.equal(
    (await shell("/complete", { code, binding }, await g.signIn(OWNER))).status,
    409,
    "a different Shell session cannot complete the link",
  );
  assert.equal((await shell("/complete", { code, binding })).status, 204);
  assert.equal((await shell("/complete", { code, binding })).status, 409, "the proof was spent");
  assert.equal((await shell("/activate", provider)).status, 204);
  assert.equal((await g.app(NOTES, "/.agos/api/list", baseline.cookie)).status, 401);
  assert.equal((await g.app(OTHER, "/.agos/api/list", otherApp.cookie)).status, 200);

  const attempt = async (subject: string) => finish(await g.app(NOTES, "/"), subject);
  const unrelated = await (await attempt("same-email-unlinked-subject")).request();
  assert.equal(unrelated.status, 403);
  assert.equal(cookieOf(unrelated, "__Host-agos_app"), "");
  assert.equal(unrelated.headers.location, undefined);
  issuer.fault("issuer");
  assert.equal((await (await attempt("verified-owner")).request()).status, 403);
  issuer.fault(undefined);
  const login = await attempt("verified-owner");
  assert.equal((await g.send(login.callback)).status, 403, "the provider attempt is browser-bound");
  const accepted = await login.request();
  assert.equal(accepted.status, 303);
  const gatewayCookie = cookieOf(accepted, "__Host-agos_app");
  assert.ok(gatewayCookie);
  const count = issuer.requests();
  assert.equal((await g.app(NOTES, "/.agos/api/list", gatewayCookie)).status, 200);
  assert.equal(issuer.requests(), count);
  assert.equal(
    (
      await g.send(new URL("/shell/session", g.control), {
        cookie: gatewayCookie.replace("__Host-agos_app", "agos_session"),
      })
    ).status,
    401,
  );
  assert.equal((await g.send(new URL("/shell/session", g.control), { cookie })).status, 204);

  assert.equal((await shell("/unlink", provider)).status, 204);
  assert.equal((await g.app(NOTES, "/.agos/api/list", gatewayCookie)).status, 401);
  assert.equal((await (await attempt("verified-owner")).request()).status, 403);
  await issuer.close();
  available = false;
  const outage = await g.app(NOTES, "/");
  assert.equal(outage.status, 403);
  assert.equal(outage.headers.location, undefined, "missing provider must not fall back to Shell login");
  assert.equal((await shell("/restore", {})).status, 204);
  assert.equal((await g.open(NOTES, OWNER)).redeemed.status, 303);
});

test("the App Gateway opens an App for its owner and refuses everything else before the runtime runs", async (t) => {
  const g = await setup(t);
  const owner = await g.open(NOTES, OWNER);
  assert.equal(owner.redeemed.status, 303);
  assert.ok(owner.cookie);
  const header = owner.redeemed.headers["set-cookie"]?.find((value) => value.startsWith("__Host-agos_app=")) ?? "";
  for (const flag of ["; Path=/;", "; HttpOnly;", "; SameSite=Lax;", "; Secure"]) assert.ok(header.includes(flag));
  assert.ok(!header.includes("Domain="));

  // Control: the owner reads, writes, and sees the trusted renderer.
  const page = await g.app(NOTES, "/", owner.cookie);
  assert.equal(page.status, 200);
  assert.match(page.body, /renderer\.js/);
  assert.equal(page.headers["cache-control"], "no-store");
  assert.equal(page.headers["referrer-policy"], "same-origin");
  const write = await g.app(NOTES, "/.agos/api/add", owner.cookie, {
    method: "POST",
    origin: NOTES,
    body: { text: "hola" },
  });
  assert.equal(write.status, 200);
  assert.deepEqual(JSON.parse((await g.app(NOTES, "/.agos/api/list", owner.cookie)).body), ["hola"]);
  const ran = () => runs.invoked;

  await t.test("unknown hosts get nothing", async () => {
    const before = ran();
    assert.equal((await g.app("https://evil.apps.test", "/.agos/api/list", owner.cookie)).status, 404);
    assert.equal(ran(), before);
  });

  await t.test("writes from another origin or without one are refused", async () => {
    const before = ran();
    for (const origin of ["https://evil.apps.test", OTHER, ""]) {
      const reply = await g.app(NOTES, "/.agos/api/add", owner.cookie, { method: "POST", origin, body: { text: "x" } });
      assert.equal(reply.status, 403);
    }
    assert.equal(ran(), before);
  });

  await t.test("only approved operations reach the App", async () => {
    const before = ran();
    assert.equal((await g.app(NOTES, "/.agos/api/stop", owner.cookie)).status, 404);
    assert.equal((await g.app(NOTES, "/.agos/api/list", owner.cookie, { method: "POST", origin: NOTES })).status, 404);
    assert.equal(
      (await g.app(NOTES, "/.agos/api/add", owner.cookie, { method: "POST", origin: NOTES, body: { text: 1 } })).status,
      400,
    );
    assert.equal(ran(), before);
  });

  await t.test("a session for another App is refused on this one", async () => {
    const before = ran();
    assert.equal((await g.app(OTHER, "/.agos/api/list", owner.cookie)).status, 401);
    assert.equal(ran(), before);
    const other = await g.open(OTHER, OWNER, owner.control);
    assert.equal((await g.app(OTHER, "/.agos/api/list", other.cookie)).status, 200);
  });

  await t.test("a handoff works once, for one browser, on one App", async () => {
    const fresh = await g.open(NOTES, OWNER, owner.control);
    assert.equal(fresh.redeemed.status, 303);
    assert.equal((await g.send(fresh.handoff, { cookie: fresh.login })).status, 403);
    const first = await g.app(NOTES, "/");
    const toControl = new URL(first.headers.location ?? "");
    const back = await g.send(toControl, { cookie: owner.control });
    const handoff = new URL(back.headers.location ?? "");
    assert.equal((await g.send(handoff, { cookie: "__Host-agos_app_login=another-browser" })).status, 403);
    const wrongApp = new URL(handoff.pathname + handoff.search, OTHER);
    assert.equal((await g.send(wrongApp, { cookie: cookieOf(first, "__Host-agos_app_login") })).status, 403);
    assert.equal((await g.send(handoff, { cookie: cookieOf(first, "__Host-agos_app_login") })).status, 403);
  });

  await t.test("a signed-in non-owner gets no App session and the App does not run", async () => {
    const before = ran();
    const member = await g.open(NOTES, "member@example.test");
    assert.equal(member.redeemed.status, 403);
    assert.equal(member.cookie, "");
    assert.equal(ran(), before);
  });

  await t.test("Shell and RPC refuse an App session; the App refuses a control session", async () => {
    assert.equal(await g.rpc({ cookie: `agos_session=${owner.cookie.split("=")[1]}`, origin: g.control }), 401);
    assert.equal(await g.rpc({ authorization: `Bearer ${owner.cookie.split("=")[1]}` }), 401);
    const api = await g.rpc({ cookie: owner.control, origin: g.control });
    assert.notEqual(typeof api, "number");
    assert.equal((await g.app(NOTES, "/.agos/api/list", `__Host-agos_app=${owner.control.split("=")[1]}`)).status, 401);
  });

  await t.test("an expired App session is refused", async () => {
    const session = await g.open(NOTES, OWNER, owner.control);
    assert.equal((await g.app(NOTES, "/.agos/api/list", session.cookie)).status, 200);
    g.advance(601_000);
    const before = ran();
    assert.equal((await g.app(NOTES, "/.agos/api/list", session.cookie)).status, 401);
    assert.equal(ran(), before);
  });

  await t.test("a revoked App session is refused", async () => {
    const session = await g.open(NOTES, OWNER, owner.control);
    assert.equal((await g.app(NOTES, "/.agos/api/list", session.cookie)).status, 200);
    const out = await g.app(NOTES, "/.agos/logout", session.cookie, { method: "POST", origin: NOTES });
    assert.equal(out.status, 200);
    assert.match(out.body, /Sesión cerrada/);
    const before = ran();
    assert.equal((await g.app(NOTES, "/.agos/api/list", session.cookie)).status, 401);
    assert.equal(ran(), before);
  });

  await t.test("a former owner is refused on the next request", async () => {
    const session = await g.open(NOTES, OWNER, owner.control);
    assert.equal((await g.app(NOTES, "/.agos/api/list", session.cookie)).status, 200);
    const member = await g.signIn("heir@example.test");
    assert.ok(member);
    const db = new DatabaseSync(g.db);
    db.prepare("UPDATE workspace SET owner_id = (SELECT id FROM user WHERE email = ?) WHERE id = ?").run(
      "heir@example.test",
      g.workspace,
    );
    db.close();
    const before = ran();
    assert.equal((await g.app(NOTES, "/.agos/api/list", session.cookie)).status, 403);
    assert.equal(ran(), before);
  });

  await t.test("the audit log records decisions without credentials", () => {
    const db = new DatabaseSync(g.db, { readOnly: true });
    const rows = db.prepare("SELECT kind, detail FROM audit_event WHERE kind LIKE 'app%'").all();
    db.close();
    const kinds = new Set(rows.map((row) => row.kind));
    for (const kind of ["app.publish", "app_session.create", "app_session.end", "app_access.refused"]) {
      assert.ok(kinds.has(kind), kind);
    }
    const text = JSON.stringify(rows);
    for (const secret of [
      owner.cookie.split("=")[1],
      owner.control.split("=")[1],
      owner.handoff.searchParams.get("code"),
    ]) {
      assert.ok(secret && !text.includes(secret));
    }
  });
});

test("the App Gateway runs list and view as read-only invocations for the owner, and its POST writes", async (t) => {
  const g = await setup(t);
  const owner = await g.open(NOTES, OWNER);
  runs.attempts = [];
  runs.tryWriteWhenReading = true;
  t.after(() => {
    runs.tryWriteWhenReading = false;
  });
  assert.equal((await g.app(NOTES, "/.agos/api/list", owner.cookie)).status, 200);
  assert.deepEqual(runs.attempts, ["read_only_caller"], "the owner's list could not write");
  // Control: the same App writes in an owner POST operation.
  const write = await g.app(NOTES, "/.agos/api/add", owner.cookie, {
    method: "POST",
    origin: NOTES,
    body: { text: "hola" },
  });
  assert.equal(write.status, 200);
  assert.deepEqual(JSON.parse(write.body), ["hola"]);
  assert.deepEqual(runs.attempts, ["read_only_caller"], "the POST did not try a read-only write");
});

test("the App Gateway answers busy with its own text when the App has too many waiting", async (t) => {
  const g = await setup(t, { env: { AGOS_MAX_APP_INVOKE_QUEUE: "1" } });
  const owner = await g.open(NOTES, OWNER);
  const release = Promise.withResolvers<void>();
  runs.hold = release.promise;
  runs.holding = 0;
  t.after(() => {
    runs.hold = undefined;
    release.resolve();
  });
  const writing = g.app(NOTES, "/.agos/api/add", owner.cookie, {
    method: "POST",
    origin: NOTES,
    body: { text: "lenta" },
  });
  while (runs.holding < 1) await setImmediate();
  // The App has room for one waiting invocation. Of two reads, one waits and the other is busy.
  const reads = [g.app(NOTES, "/.agos/api/list", owner.cookie), g.app(NOTES, "/.agos/api/list", owner.cookie)];
  // Only the busy one answers while the writer holds the App.
  const refused = await Promise.race(reads);
  assert.equal(refused.status, 503);
  assert.deepEqual(JSON.parse(refused.body), {
    code: "busy",
    error: "La app está ocupada. Intenta de nuevo en un momento.",
  });
  release.resolve();
  assert.equal((await writing).status, 200);
  const statuses = (await Promise.all(reads)).map((read) => read.status).sort();
  assert.deepEqual(statuses, [200, 503], "the one that waited ran, and the process kept running");
});

test("the Shell runs its app view as a read-only invocation, and answers busy with its own text", async (t) => {
  const g = await setup(t, { checklist: true, shellApp: true, env: { AGOS_MAX_APP_INVOKE_QUEUE: "1" } });
  runs.binding = "ITEMS";
  t.after(() => {
    runs.binding = "NOTES";
    runs.tryWriteWhenReading = false;
    runs.hold = undefined;
  });
  const cookie = await g.signIn(OWNER);
  const path = `/shell/api/apps/${g.shellAppId}`;
  const view = () => g.send(new URL(path, g.control), { cookie });
  const post = (action: string, body: unknown) =>
    g.send(
      new URL(`${path}/${action}`, g.control),
      { cookie, origin: g.control, "content-type": "application/json" },
      "POST",
      JSON.stringify(body),
    );
  runs.attempts = [];
  runs.tryWriteWhenReading = true;
  assert.equal((await view()).status, 200);
  assert.deepEqual(runs.attempts, ["read_only_caller"], "the owner's view could not write");
  runs.tryWriteWhenReading = false;
  // Control: the owner's POST route writes on the same App.
  assert.equal((await post("add", { text: "hola" })).status, 200);

  const release = Promise.withResolvers<void>();
  runs.hold = release.promise;
  runs.holding = 0;
  const writing = post("add", { text: "lenta" });
  while (runs.holding < 1) await setImmediate();
  const reads = [view(), view()];
  const refused = await Promise.race(reads);
  assert.equal(refused.status, 503);
  assert.deepEqual(JSON.parse(refused.body), {
    code: "busy",
    error: "La app está ocupada. Intenta de nuevo en un momento.",
  });
  release.resolve();
  assert.equal((await writing).status, 200);
  assert.deepEqual((await Promise.all(reads)).map((read) => read.status).sort(), [200, 503]);
});

const READ_ONLY_REFUSAL = { code: "read_only_caller", error: "La invocación es de solo lectura." };

test("a read_only_caller refusal that the App lets propagate reaches the App Gateway with its code and text", async (t) => {
  const g = await setup(t);
  const owner = await g.open(NOTES, OWNER);
  runs.tryWriteWhenReading = true;
  runs.propagateRefusal = true;
  t.after(() => {
    runs.tryWriteWhenReading = false;
    runs.propagateRefusal = false;
  });
  const refused = await g.app(NOTES, "/.agos/api/list", owner.cookie);
  assert.equal(refused.status, 403);
  assert.deepEqual(JSON.parse(refused.body), READ_ONLY_REFUSAL);
  // Control: the same list answers when the App writes nothing.
  runs.propagateRefusal = false;
  runs.tryWriteWhenReading = false;
  assert.equal((await g.app(NOTES, "/.agos/api/list", owner.cookie)).status, 200);
});

test("a read_only_caller refusal that the App lets propagate reaches the Shell with its code and text", async (t) => {
  const g = await setup(t, { checklist: true, shellApp: true });
  runs.binding = "ITEMS";
  runs.tryWriteWhenReading = true;
  runs.propagateRefusal = true;
  t.after(() => {
    runs.binding = "NOTES";
    runs.tryWriteWhenReading = false;
    runs.propagateRefusal = false;
  });
  const cookie = await g.signIn(OWNER);
  const view = () => g.send(new URL(`/shell/api/apps/${g.shellAppId}`, g.control), { cookie });
  const refused = await view();
  assert.equal(refused.status, 403);
  assert.deepEqual(JSON.parse(refused.body), READ_ONLY_REFUSAL);
  runs.propagateRefusal = false;
  runs.tryWriteWhenReading = false;
  assert.equal((await view()).status, 200, "control: the same view answers when the App writes nothing");
});

/** Holds an App method in flight until the test releases it. */
function holdInvocation(t: TestContext, method = "add") {
  const release = Promise.withResolvers<void>();
  runs.hold = release.promise;
  runs.holdMethod = method;
  runs.holding = 0;
  t.after(() => {
    runs.hold = undefined;
    runs.holdMethod = "add";
    runs.failAfterHold = false;
    release.resolve();
  });
  return release.resolve;
}

test("the App Gateway withholds a read-only result after logout", async (t) => {
  const g = await setup(t);
  const first = await g.open(NOTES, OWNER);
  const second = await g.open(NOTES, OWNER, first.control);
  const added = await g.app(NOTES, "/.agos/api/add", first.cookie, {
    method: "POST",
    origin: NOTES,
    body: { text: "nota privada" },
  });
  assert.equal(added.status, 200);
  const list = (cookie: string) => g.app(NOTES, "/.agos/api/list", cookie);
  const release = holdInvocation(t, "list");
  const reading = list(first.cookie);
  while (runs.holding < 1) await setImmediate();
  const logout = await g.app(NOTES, "/.agos/logout", first.cookie, { method: "POST", origin: NOTES });
  release();
  assert.equal(logout.status, 200);
  const refused = await reading;
  const control = await list(second.cookie);
  assert.equal(control.status, 200);
  assert.deepEqual(JSON.parse(control.body), ["nota privada"]);
  assert.equal(refused.status, 401);
  assert.doesNotMatch(refused.body, /nota privada/);
});

test("the App Gateway answers the denial, not the App error, when access lapses before the App fails", async (t) => {
  const g = await setup(t);
  const first = await g.open(NOTES, OWNER);
  const second = await g.open(NOTES, OWNER, first.control);
  const list = (cookie: string) => g.app(NOTES, "/.agos/api/list", cookie);
  const release = holdInvocation(t, "list");
  runs.failAfterHold = true;
  const reading = list(first.cookie);
  while (runs.holding < 1) await setImmediate();
  assert.equal((await g.app(NOTES, "/.agos/logout", first.cookie, { method: "POST", origin: NOTES })).status, 200);
  release();
  assert.equal((await reading).status, 401, "the denial of the route, not 502");
  // Control: the same failure with a valid session is the App's 502.
  const failing = list(second.cookie);
  assert.equal((await failing).status, 502);
});

test("the Shell answers the denial, not the App error, when its App is published before the App fails", async (t) => {
  const g = await setup(t, { checklist: true, shellApp: true });
  const cookie = await g.signIn(OWNER);
  const view = () => g.send(new URL(`/shell/api/apps/${g.shellAppId}`, g.control), { cookie });
  assert.ok(g.shellAppId);
  const release = holdInvocation(t, "view");
  runs.failAfterHold = true;
  const reading = view();
  while (runs.holding < 1) await setImmediate();
  const store = new Store(g.db);
  try {
    store.appAccess.publish(store.localOrg(), new Map([[NOTES, g.shellAppId]]));
  } finally {
    await store.close();
    release();
  }
  const refused = await reading;
  assert.equal(refused.status, 403, "the denial of the route, not 502");
  assert.equal(refused.body, "");
});

test("the Shell withholds a view when its App is published during the invocation", async (t) => {
  const g = await setup(t, { checklist: true, shellApp: true });
  const cookie = await g.signIn(OWNER);
  const view = () => g.send(new URL(`/shell/api/apps/${g.shellAppId}`, g.control), { cookie });
  assert.deepEqual(JSON.parse((await view()).body), { title: "Lista", items: [], capacity: 20 });
  assert.ok(g.shellAppId);
  const release = holdInvocation(t, "view");
  const reading = view();
  while (runs.holding < 1) await setImmediate();
  const store = new Store(g.db);
  try {
    store.appAccess.publish(store.localOrg(), new Map([[NOTES, g.shellAppId]]));
  } finally {
    await store.close();
    release();
  }
  const refused = await reading;
  assert.equal(refused.status, 403);
  assert.equal(refused.body, "");
});

test("the App Gateway asks again for the session when a POST that waited in the gate starts", async (t) => {
  const g = await setup(t);
  const first = await g.open(NOTES, OWNER);
  const second = await g.open(NOTES, OWNER, first.control);
  const release = holdInvocation(t);
  const post = (cookie: string, text: string) =>
    g.app(NOTES, "/.agos/api/add", cookie, { method: "POST", origin: NOTES, body: { text } });
  const writing = post(first.cookie, "lenta");
  while (runs.holding < 1) await setImmediate();
  const queued = post(second.cookie, "tarde");
  await sleep(100);
  // The session of the queued POST ends while it waits.
  assert.equal((await g.app(NOTES, "/.agos/logout", second.cookie, { method: "POST", origin: NOTES })).status, 200);
  release();
  assert.equal((await queued).status, 401, "the denial of the route, not a write");
  // Control: a valid session's POST writes.
  assert.equal((await writing).status, 200);
  assert.deepEqual(JSON.parse((await g.app(NOTES, "/.agos/api/list", first.cookie)).body), ["lenta"]);
});

test("the Shell asks again for the session when a POST that waited in the gate starts", async (t) => {
  const g = await setup(t, { checklist: true, shellApp: true });
  runs.binding = "ITEMS";
  t.after(() => {
    runs.binding = "NOTES";
  });
  const first = await g.signIn(OWNER);
  const second = await g.signIn(OWNER);
  const path = `/shell/api/apps/${g.shellAppId}`;
  const post = (cookie: string, text: string) =>
    g.send(
      new URL(`${path}/add`, g.control),
      { cookie, origin: g.control, "content-type": "application/json" },
      "POST",
      JSON.stringify({ text }),
    );
  const release = holdInvocation(t);
  const writing = post(first, "lenta");
  while (runs.holding < 1) await setImmediate();
  const queued = post(second, "tarde");
  await sleep(100);
  const out = await g.send(new URL("/auth/logout", g.control), { cookie: second, origin: g.control }, "POST");
  assert.equal(out.status, 204);
  release();
  assert.equal((await queued).status, 401, "the denial of the route, not a write");
  assert.equal((await writing).status, 200, "control: a valid session's POST writes");
  // The next write sees the notes: the one of the lapsed session never landed.
  assert.deepEqual(JSON.parse((await post(first, "fin")).body), ["lenta", "fin"]);
});

test("RPC asks again for the token when an invoke that waited in the gate starts", async (t) => {
  const g = await setup(t);
  const session = await g.open(NOTES, OWNER);
  const api = (await g.rpc({ cookie: session.control, origin: g.control })) as unknown as Api;
  const [kept, revoked] = [await api.createApiToken("kept", 600), await api.createApiToken("revoked", 600)];
  const first = (await g.rpc({ authorization: `Bearer ${kept.token}` })) as unknown as Api;
  const second = (await g.rpc({ authorization: `Bearer ${revoked.token}` })) as unknown as Api;
  const { id } = await first.startApp(g.appId as AppId);
  const release = holdInvocation(t);
  const writing = Promise.resolve(first.invoke(id, "add", ["lenta"]));
  while (runs.holding < 1) await setImmediate();
  const queued = Promise.resolve(second.invoke(id, "add", ["tarde"]));
  await sleep(100);
  await api.revokeApiToken(revoked.id);
  release();
  await assert.rejects(queued, { message: "La sesión o el token ya no es válido." });
  assert.deepEqual(await writing, ["lenta"], "control: a valid token's invoke writes");
  assert.deepEqual(await first.invoke(id, "list", []), ["lenta"]);
});

type Ran = { run: { id: string; state: string; steps: { id: string; nodeId: string }[] }; spec: unknown };

/** The Shell's flow routes for a signed-in owner, with an enabled flow of `nodes` after a manual trigger, in order. */
async function flowRoutes(t: TestContext, nodes: (shellAppId: string | undefined) => { id: string }[]) {
  const g = await setup(t, { checklist: true, shellApp: true });
  runs.binding = "ITEMS";
  t.after(() => {
    runs.binding = "NOTES";
  });
  const owner = await g.signIn(OWNER);
  const call = (cookie: string, path: string, body?: unknown) =>
    g.send(
      new URL(`/shell/api/${path}`, g.control),
      { cookie, origin: g.control, "content-type": "application/json" },
      body === undefined ? "GET" : "POST",
      body === undefined ? undefined : JSON.stringify(body),
    );
  const steps = [{ id: "start", kind: "trigger.manual" }, ...nodes(g.shellAppId)];
  const spec = {
    version: 1,
    nodes: steps,
    edges: steps.slice(1).map((node, at) => ({ from: steps[at]?.id, to: node.id })),
  };
  const created = await call(owner, "flows", { workspaceId: g.workspace, name: "Lectura", spec });
  assert.equal(created.status, 201);
  const flowId = (JSON.parse(created.body) as { flow: { id: string } }).flow.id;
  assert.equal((await call(owner, `flows/${flowId}/enable`, {})).status, 200);
  /**
   * Sends one flow action while the App holds its view, and ends the session of `cookie` before the App answers.
   * `during` runs in that window too, with the session ended.
   */
  async function lapse(path: string, during = () => {}) {
    const cookie = await g.signIn(OWNER);
    const release = holdInvocation(t, "view");
    const answer = call(cookie, path, {});
    while (runs.holding < 1) await setImmediate();
    const out = await g.send(new URL("/auth/logout", g.control), { cookie, origin: g.control }, "POST");
    assert.equal(out.status, 204);
    during();
    release();
    return answer;
  }
  return { g, owner, call, lapse, flowId, spec };
}

const read = (id: string) => (appId: string | undefined) => ({
  id,
  kind: "app.invoke",
  appId,
  method: "view",
  arguments: [],
});

test("a flow route withholds the run when the session ends while the flow calls its App", async (t) => {
  const { owner, call, lapse, flowId, spec } = await flowRoutes(t, (appId) => [
    read("read")(appId),
    { id: "ask", kind: "approval" },
    read("again")(appId),
  ]);

  const ranLapsed = await lapse(`flows/${flowId}/run`);
  assert.equal(ranLapsed.status, 401, "a run that finished after sign-out answers no flow data");
  assert.equal(ranLapsed.body, "");
  // Control: the same run with the session alive answers its steps and the spec.
  const ran = await call(owner, `flows/${flowId}/run`, {});
  assert.equal(ran.status, 200);
  const view = JSON.parse(ran.body) as Ran;
  assert.equal(view.run.state, "waiting");
  assert.deepEqual(view.spec, spec);

  const history = JSON.parse((await call(owner, `flows/${flowId}/runs`)).body) as { runs: { id: string }[] };
  const lapsedRun = history.runs.find(({ id }) => id !== view.run.id);
  assert.ok(lapsedRun, "the lapsed request still ran the flow");
  const ask = (run: Ran) => run.run.steps.find(({ nodeId }) => nodeId === "ask")?.id;
  const lapsedView = JSON.parse((await call(owner, `flow-runs/${lapsedRun.id}`)).body) as Ran;
  const approveLapsed = await lapse(`flow-runs/${lapsedRun.id}/steps/${ask(lapsedView)}/approve`);
  assert.equal(approveLapsed.status, 401, "an approval that finished after sign-out answers no flow data");
  assert.equal(approveLapsed.body, "");
  // Control: an approval with the session alive answers the run.
  const approved = await call(owner, `flow-runs/${view.run.id}/steps/${ask(view)}/approve`, {});
  assert.equal(approved.status, 200);
  assert.equal((JSON.parse(approved.body) as Ran).run.state, "done");
});

test("a flow route withholds the refusal of an action that fails after the session ended", async (t) => {
  const { g, owner, call, lapse, flowId } = await flowRoutes(t, (appId) => [read("read")(appId)]);
  assert.ok(await g.signIn("heir@example.test"));
  /** The workspace changes hands while the App holds the run, so the run's answer fails as unavailable. */
  const handTo = (email: string) => () => {
    const db = new DatabaseSync(g.db);
    db.prepare("UPDATE workspace SET owner_id = (SELECT id FROM user WHERE email = ?) WHERE id = ?").run(
      email,
      g.workspace,
    );
    db.close();
  };
  const lapsed = await lapse(`flows/${flowId}/run`, handTo("heir@example.test"));
  assert.equal(lapsed.status, 401, "the denial of the route, not the flow's refusal");
  assert.equal(lapsed.body, "");
  // Control: the same failure with the session alive answers the refusal.
  handTo(OWNER)();
  const release = holdInvocation(t, "view");
  const failing = call(owner, `flows/${flowId}/run`, {});
  while (runs.holding < 1) await setImmediate();
  handTo("heir@example.test")();
  release();
  const refused = await failing;
  assert.equal(refused.status, 404);
  assert.deepEqual(JSON.parse(refused.body), { error: "Ese flujo no está disponible." });
});

test("a flow route withholds a retried run when the session ends while the flow calls its App", async (t) => {
  const { g, owner, call, lapse, flowId } = await flowRoutes(t, (appId) => [read("read")(appId)]);
  /** A finished run whose App step is back to unknown, as a crash leaves a step with its effect marker. */
  const unknownRun = async () => {
    const ran = await call(owner, `flows/${flowId}/run`, {});
    assert.equal(ran.status, 200);
    const { run } = JSON.parse(ran.body) as Ran;
    const db = new DatabaseSync(g.db);
    db.prepare("UPDATE flow_run SET state = 'blocked' WHERE id = ?").run(run.id);
    db.prepare("UPDATE flow_step SET state = 'unknown' WHERE run_id = ? AND node_id = 'read'").run(run.id);
    db.close();
    return run.id;
  };
  const lapsed = await lapse(`flow-runs/${await unknownRun()}/retry`);
  assert.equal(lapsed.status, 401, "a retry that finished after sign-out answers no flow data");
  assert.equal(lapsed.body, "");
  // Control: the same retry with the session alive answers the run.
  const retried = await call(owner, `flow-runs/${await unknownRun()}/retry`, {});
  assert.equal(retried.status, 200);
  assert.equal((JSON.parse(retried.body) as Ran).run.state, "done");
});
