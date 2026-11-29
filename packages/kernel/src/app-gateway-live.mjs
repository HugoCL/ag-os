// Live proof for the App Gateway: Caddy TLS proxy, local test issuer, kernel with the container runtime, deployed App.
// Usage: node packages/kernel/src/app-gateway-live.mjs [--hold]   (needs Docker, caddy:2, node:26-alpine, ports 443/7070/7071)
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { newWebSocketRpcSession } from "capnweb";
import WebSocket from "ws";
import { clientId, clientSecret, startIssuer } from "./test-issuer.ts";
import { cookieOf, makeCerts, send, startProxy, waitFor } from "./tls-proxy.mjs";

const CONTROL = "https://agos.localhost";
const NOTES = "https://notes.apps.localhost";
const OWNER = "owner@example.test";
const MEMBER = "member@example.test";
const hold = process.argv.includes("--hold");
const dir = mkdtempSync(join(homedir(), ".agos-gateway-live-"));
const state = join(dir, "state");
mkdirSync(state, { mode: 0o700 });
const ca = makeCerts(dir, ["agos.localhost", "notes.apps.localhost"]);
const issuer = await startIssuer();
const stopProxy = startProxy(dir, "agos-gateway-proxy", { "agos.localhost": 7070, "notes.apps.localhost": 7071 });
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
};
const ok = (line) => console.log(`✔ ${line}`);
let kernel;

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

try {
  // Deploy the trusted App fixture as its owner.
  kernel = await startKernel();
  await waitFor(async () => (await send(ca, `${CONTROL}/auth/logout`, { method: "POST" })).status === 403, "proxy");
  const owner = await rpc({ cookie: await controlLogin(OWNER), origin: CONTROL });
  const place = await owner.api.createWorkspace("Taller");
  const bundle = await owner.api.uploadBundle("main.js", [
    { path: "main.js", bytes: readFileSync(new URL("./gateway-app.js", import.meta.url)) },
  ]);
  const app = await owner.api.createApp("Notas", place.id, bundle.id, "container");
  const resource = await owner.api.createResource(place.id, "kv");
  await owner.api.createGrant(app.id, resource.id, "NOTES", ["get", "put"]);
  owner.socket.close();
  await stopKernel();
  // Publish it on its exact origin.
  kernel = await startKernel({ AGOS_APP_ROUTES: `${NOTES}=${app.id}` });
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

  if (hold) {
    issuer.signInAs(OWNER);
    console.log(`CA: ${join(dir, "ca.pem")}`);
    console.log(`Listo: ${NOTES} (escribe owner o member para cambiar el usuario del emisor; Ctrl+C para salir)`);
    const lines = createInterface({ input: process.stdin });
    process.once("SIGINT", () => lines.close());
    for await (const line of lines) {
      issuer.signInAs(line.trim() === "member" ? MEMBER : OWNER);
      console.log(`Emisor: ${line.trim() === "member" ? MEMBER : OWNER}`);
    }
  }
} finally {
  if (kernel && kernel.exitCode === null) await stopKernel();
  stopProxy();
  await issuer.close();
  rmSync(dir, { recursive: true, force: true });
}
