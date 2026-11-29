// Live App Gateway proof: two local issuers, published Apps and the container runtime behind Caddy.
// Usage: node packages/kernel/src/app-gateway-live.mjs [--hold]   (needs Docker, caddy:2, node:26-alpine, ports 443/7070/7071)
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { newWebSocketRpcSession } from "capnweb";
import WebSocket from "ws";
import { brief } from "./app-draft-live.mjs";
import { clientId, clientSecret, startIssuer } from "./test-issuer.ts";
import { startModelFixture } from "./test-model.ts";
import { cookieOf, makeCerts, send, startProxy, waitFor } from "./tls-proxy.mjs";

const CONTROL = "https://agos.localhost";
const NOTES = "https://notes.apps.localhost";
const CHECKLIST = "https://checklist.apps.localhost";
const OWNER = "owner@example.test";
const MEMBER = "member@example.test";
const hold = process.argv.includes("--hold");
const dir = mkdtempSync(join(homedir(), ".agos-gateway-live-"));
const state = join(dir, "state");
mkdirSync(state, { mode: 0o700 });
const ca = makeCerts(dir, ["agos.localhost", "notes.apps.localhost", "checklist.apps.localhost"]);
const issuer = await startIssuer();
const alternate = await startIssuer("client_secret_post");
const model = await startModelFixture();
const stopProxy = startProxy(dir, "agos-gateway-proxy", {
  "agos.localhost": 7070,
  "notes.apps.localhost": 7071,
  "checklist.apps.localhost": 7071,
});
const env = {
  ...process.env,
  AGOS_DEV_OIDC_HTTP: "1",
  AGOS_STATE_DIR: state,
  AGOS_PORT: "7070",
  AGOS_OIDC_ISSUER: issuer.issuer,
  AGOS_OIDC_CLIENT_ID: clientId,
  AGOS_OIDC_CLIENT_SECRET: clientSecret,
  AGOS_OIDC_REDIRECT_URI: `${CONTROL}/auth/callback`,
  AGOS_ALLOWED_ORIGINS: CONTROL,
  AGOS_APP_GATEWAY_PORT: "7071",
  AGOS_ALTERNATE_SECRET: clientSecret,
  AGOS_MODEL_ENDPOINT: model.endpoint,
  AGOS_MODEL_NAME: "draft-fixture",
  AGOS_MODEL_TOOLS: "display-ui,app-draft",
};
const ok = (line) => console.log(`✔ ${line}`);
let kernel;
let alternateOnline = true;
const stopAlternate = async () => {
  if (alternateOnline) {
    await alternate.close();
    alternateOnline = false;
  }
};

async function startKernel(extra = {}) {
  const child = spawn(process.execPath, [new URL("./main.ts", import.meta.url).pathname], {
    env: { ...env, ...extra },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const [line] = await Promise.race([once(child.stdout, "data"), once(child, "exit").then(() => ["exited"])]);
  assert.match(String(line), /Kernel en ws:/);
  return child;
}
async function stopKernel() {
  kernel.kill("SIGTERM");
  await once(kernel, "exit");
}

/** Control-origin login, as the Shell does it today. */
async function controlLogin(email) {
  issuer.signInAs(email);
  const login = await send(ca, `${CONTROL}/auth/login`);
  const callback = (await fetch(login.headers.location, { redirect: "manual" })).headers.get("location");
  const done = await send(ca, callback, { headers: { cookie: cookieOf(login, "__Host-agos_oidc") } });
  assert.equal(done.status, 200);
  return cookieOf(done, "__Host-agos_session");
}
function rpc(headers) {
  const socket = new WebSocket(`${CONTROL.replace("https:", "wss:")}/rpc`, { headers, ca });
  return Promise.race([
    once(socket, "open").then(() => ({ socket, api: newWebSocketRpcSession(socket) })),
    once(socket, "unexpected-response").then(([, response]) => ({ socket, status: response.statusCode })),
  ]);
}
/** Opens the App as a fresh browser: App origin, control login at the issuer, single-use handoff back. */
async function openApp(email) {
  issuer.signInAs(email);
  const first = await send(ca, `${NOTES}/`);
  assert.equal(first.status, 303);
  const login = await send(ca, first.headers.location);
  const callback = (await fetch(login.headers.location, { redirect: "manual" })).headers.get("location");
  const back = await send(ca, callback, { headers: { cookie: cookieOf(login, "__Host-agos_oidc") } });
  assert.equal(new URL(back.headers.location).origin, NOTES);
  const redeemed = await send(ca, back.headers.location, {
    headers: { cookie: cookieOf(first, "__Host-agos_app_login") },
  });
  return { redeemed, cookie: cookieOf(redeemed, "__Host-agos_app") };
}
function runtimeActivity() {
  const db = new DatabaseSync(join(state, "control.sqlite"), { readOnly: true });
  try {
    return db.prepare("SELECT count(*) AS n FROM audit_event WHERE kind IN ('process.start', 'capability.call')").get()
      .n;
  } finally {
    db.close();
  }
}

function shellApi(cookie, path, body) {
  return send(ca, `${CONTROL}/shell/api/${path}`, {
    headers: { cookie, ...(body && { "content-type": "application/json", origin: CONTROL }) },
    ...(body && { method: "POST", body: JSON.stringify(body) }),
  });
}

async function finishAlternate(first) {
  assert.equal(first.status, 303);
  const authorize = new URL(first.headers.location);
  assert.equal(authorize.origin, alternate.issuer);
  const callback = (await fetch(authorize, { redirect: "manual" })).headers.get("location");
  return send(ca, callback, { headers: { cookie: cookieOf(first, "__Host-agos_app_oidc") } });
}

try {
  // Deploy the trusted App fixture as its owner.
  kernel = await startKernel();
  await waitFor(async () => (await send(ca, `${CONTROL}/auth/logout`, { method: "POST" })).status === 403, "proxy");
  const ownerCookie = await controlLogin(OWNER);
  const owner = await rpc({ cookie: ownerCookie, origin: CONTROL });
  const place = await owner.api.createWorkspace("Taller");
  const bundle = await owner.api.uploadBundle("main.js", [
    { path: "main.js", bytes: readFileSync(new URL("./gateway-app.js", import.meta.url)) },
  ]);
  const app = await owner.api.createApp("Notas", place.id, bundle.id, "container");
  const resource = await owner.api.createResource(place.id, "kv");
  await owner.api.createGrant(app.id, resource.id, "NOTES", ["get", "put"]);
  owner.socket.close();
  const chat = await shellApi(ownerCookie, "chats", {});
  assert.equal(chat.status, 201);
  const chatPath = `chats/${JSON.parse(chat.body).chat.id}`;
  const turn = await shellApi(ownerCookie, `${chatPath}/messages`, { prompt: brief, requestId: randomUUID() });
  assert.equal(turn.status, 200);
  assert.match(turn.body, /"tool-output-available"/);
  const detail = await shellApi(ownerCookie, chatPath);
  assert.equal(detail.status, 200);
  const { drafts } = JSON.parse(detail.body);
  assert.equal(drafts.length, 1);
  const confirmed = await shellApi(ownerCookie, `drafts/${drafts[0].id}/confirm`, {});
  assert.equal(confirmed.status, 200);
  const { appId } = JSON.parse(confirmed.body);
  await stopKernel();
  kernel = await startKernel({
    AGOS_APP_ROUTES: `${NOTES}=${app.id},${CHECKLIST}=${appId}`,
    AGOS_APP_PROVIDERS: JSON.stringify([
      {
        app: appId,
        id: "alternate",
        label: "Proveedor de la organización",
        issuer: alternate.issuer,
        clientId,
        secretRef: "AGOS_ALTERNATE_SECRET",
        tokenAuthMethod: "client_secret_post",
      },
    ]),
  });
  ok(`App ${app.id} published at ${NOTES} behind Caddy`);

  const session = await openApp(OWNER);
  assert.equal(session.redeemed.status, 303);
  const write = await send(ca, `${NOTES}/.agos/api/add`, {
    method: "POST",
    headers: { cookie: session.cookie, origin: NOTES, "content-type": "application/json" },
    body: JSON.stringify({ text: "Nota del dueño" }),
  });
  assert.equal(write.status, 200);
  assert.equal(write.headers["cache-control"], "no-store");
  assert.deepEqual(JSON.parse(write.body), ["Nota del dueño"]);
  ok("owner signed in through the issuer and changed data in the deployed App (container runtime)");

  let before = runtimeActivity();
  const member = await openApp(MEMBER);
  assert.equal(member.redeemed.status, 403);
  assert.equal(member.cookie, "");
  assert.equal(runtimeActivity(), before);
  ok("signed-in non-owner got 403 and no App session; no process start or capability call happened");

  assert.equal((await send(ca, `${NOTES}/.agos/api/list`, { headers: { cookie: session.cookie } })).status, 200);
  const out = await send(ca, `${NOTES}/.agos/logout`, {
    method: "POST",
    headers: { cookie: session.cookie, origin: NOTES },
  });
  assert.equal(out.status, 200);
  before = runtimeActivity();
  assert.equal((await send(ca, `${NOTES}/.agos/api/list`, { headers: { cookie: session.cookie } })).status, 401);
  assert.equal(runtimeActivity(), before);
  ok("revoked owner session got 401 on replay; the App did not run");

  const networks = execFileSync(
    "docker",
    ["ps", "--filter", "label=agos.process", "--format", "{{.Names}} {{.Networks}} {{.Ports}}"],
    { encoding: "utf8" },
  ).trim();
  assert.ok(networks && networks.split("\n").every((line) => /^\S+ none\s*$/.test(line)), networks);
  const listeners = execFileSync("ss", ["-ltnH"], { encoding: "utf8" });
  for (const port of [7070, 7071]) assert.match(listeners, new RegExp(`127\\.0\\.0\\.1:${port}\\s`));
  assert.doesNotMatch(listeners, /(0\.0\.0\.0|\*|\[::\]):(7070|7071)\s/);
  for (const url of ["https://localhost/", "https://evil.apps.localhost/"]) {
    await assert.rejects(send(ca, url));
  }
  ok(
    `runtime has no public route: container network none (${networks}); kernel and gateway listen on 127.0.0.1 only; the proxy serves no other host`,
  );

  const control = await controlLogin(OWNER);
  const shell = await rpc({ cookie: control, origin: CONTROL });
  assert.equal((await shell.api.whoAmI()).email, OWNER);
  shell.socket.close();
  const appOnRpc = await rpc({ cookie: `__Host-agos_session=${session.cookie.split("=")[1]}`, origin: CONTROL });
  assert.equal(appOnRpc.status, 401);
  ok("control-origin login still opens RPC (whoAmI = owner); an App session does not");

  const accessPath = `apps/${appId}/access`;
  assert.equal((await shellApi(control, `apps/${appId}`)).status, 403);
  alternate.signInAs(OWNER, "linked-owner");
  if (hold) {
    issuer.signInAs(OWNER);
    console.log(`CA: ${join(dir, "ca.pem")}`);
    console.log(`Certificado: ${join(dir, "site.pem")}`);
    console.log(`Configuración: ${CONTROL}/shell/apps/${appId}; apps: ${CHECKLIST} y ${NOTES}`);
    console.log("Escribe owner, unlinked o stop para controlar el segundo emisor; Ctrl+C para salir.");
    const lines = createInterface({ input: process.stdin });
    process.once("SIGINT", () => lines.close());
    for await (const line of lines) {
      const action = line.trim();
      if (action === "stop") await stopAlternate();
      else alternate.signInAs(OWNER, action === "unlinked" ? "same-email-unlinked" : "linked-owner");
      console.log(`Emisor alternativo: ${action}`);
    }
  } else {
    const binding = randomUUID();
    const provider = { provider: "alternate" };
    const link = await shellApi(control, `${accessPath}/link`, { ...provider, binding });
    assert.equal(link.status, 200);
    const linked = await finishAlternate(await send(ca, JSON.parse(link.body).location));
    assert.equal(linked.status, 303);
    const code = new URLSearchParams(new URL(linked.headers.location).hash.slice(1)).get("link");
    assert.equal((await shellApi(control, `${accessPath}/complete`, { code, binding })).status, 204);
    assert.equal((await shellApi(control, `${accessPath}/activate`, provider)).status, 204);
    const signedIn = await finishAlternate(await send(ca, CHECKLIST));
    assert.equal(signedIn.status, 303);
    const appCookie = cookieOf(signedIn, "__Host-agos_app");
    const headers = { cookie: appCookie };
    const read = () => send(ca, `${CHECKLIST}/.agos/api/view`, { headers });
    const checklist = await read();
    assert.equal(checklist.status, 200);
    assert.equal(JSON.parse(checklist.body).title, "Lista de mudanza");
    assert.equal((await openApp(OWNER)).redeemed.status, 303);
    ok("fresh sign-ins open the source-free checklist via the alternate issuer and Notes via the default");
    alternate.signInAs(OWNER, "same-email-unlinked");
    const denied = await finishAlternate(await send(ca, CHECKLIST));
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.location, undefined);
    ok("a valid account with the same email and a different subject got 403, without fallback");
    await stopAlternate();
    assert.equal((await send(ca, CHECKLIST)).status, 403);
    assert.equal((await read()).status, 200);
    assert.equal((await shellApi(control, `${accessPath}/restore`, {})).status, 204);
    assert.equal((await read()).status, 401);
    assert.equal(new URL((await send(ca, CHECKLIST)).headers.location).origin, CONTROL);
    ok("Shell restored default with the alternate issuer stopped; the old App session got 401");
  }
} finally {
  if (kernel && kernel.exitCode === null) await stopKernel();
  stopProxy();
  await issuer.close();
  await stopAlternate();
  await model.close();
  rmSync(dir, { recursive: true, force: true });
}
