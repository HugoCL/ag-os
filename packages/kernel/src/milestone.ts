import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import type { Action, AuditEvent, IdentityApi, ProcessApi, StoreApi } from "@ag-os/protocol";
import { newWebSocketRpcSession } from "capnweb";
import WebSocket from "ws";
import { adminEmail, clientId, clientSecret, startIssuer } from "./test-issuer.ts";

const exec = promisify(execFile);
const origin = "http://127.0.0.1:8740";
const [network, egress] = process.argv.slice(2);
assert.ok(network && egress);
const pass = (message: string) => console.log(`PASS ${message}`);

await assert.rejects(
  fetch(egress, { signal: AbortSignal.timeout(2000) }),
  (error: Error) =>
    error.name === "TimeoutError" ||
    ["ENETUNREACH", "EHOSTUNREACH"].includes((error.cause as NodeJS.ErrnoException | undefined)?.code ?? ""),
);
pass("Red cerrada: el mismo destino HTTP responde en la red de control y no responde desde la red del kernel");

const issuer = await startIssuer();
const env = {
  ...process.env,
  AGOS_PORT: "8740",
  AGOS_DEV_OIDC_HTTP: "1",
  AGOS_OIDC_ISSUER: issuer.issuer,
  AGOS_OIDC_CLIENT_ID: clientId,
  AGOS_OIDC_CLIENT_SECRET: clientSecret,
  AGOS_OIDC_REDIRECT_URI: `${origin}/auth/callback`,
  AGOS_ALLOWED_ORIGINS: origin,
  AGOS_FIRST_ADMINS: adminEmail,
};
const kernel = spawn(process.execPath, ["packages/kernel/src/main.ts"], { env, stdio: ["ignore", "pipe", "inherit"] });
const exited = once(kernel, "exit");
const sockets: WebSocket[] = [];
type Api = IdentityApi & StoreApi & ProcessApi;

async function signIn(email: string) {
  const request = (url: URL, cookie?: string) =>
    fetch(url, { redirect: "manual", headers: cookie ? { cookie } : {}, signal: AbortSignal.timeout(5000) });
  const login = await request(new URL("/auth/login", origin));
  assert.equal(login.status, 303);
  const authorization = new URL(login.headers.get("location") ?? "");
  assert.equal(authorization.origin, issuer.issuer);
  authorization.searchParams.set("test_email", email);
  const authorized = await request(authorization);
  assert.equal(authorized.status, 303);
  const callback = await request(
    new URL(authorized.headers.get("location") ?? ""),
    login.headers.getSetCookie()[0]?.split(";")[0],
  );
  assert.equal(callback.status, 200);
  const cookie = callback.headers
    .getSetCookie()
    .find((header) => header.startsWith("agos_session="))
    ?.split(";")[0];
  assert.ok(cookie);
  const socket = new WebSocket(`${origin.replace("http:", "ws:")}/rpc`, {
    headers: { cookie, origin },
    handshakeTimeout: 5000,
  });
  sockets.push(socket);
  await once(socket, "open");
  const api = newWebSocketRpcSession<Api>(socket as unknown as globalThis.WebSocket);
  const identity = await api.whoAmI();
  assert.equal(identity.email, email);
  return { api, identity };
}

try {
  const first = await Promise.race([once(kernel.stdout, "data"), exited.then(() => [])]);
  assert.match(String(first[0]), /Kernel en ws:/);
  assert.equal((await fetch(`${issuer.issuer}/.well-known/openid-configuration`)).status, 200);
  pass("Kernel e IdP de prueba iniciados");

  const { api: admin, identity: administrator } = await signIn(adminEmail);
  const { api: member, identity } = await signIn("member@example.test");
  assert.equal(administrator.role, "admin");
  assert.equal(identity.role, "member");
  const workspace = await member.createWorkspace("Taller");
  const bundle = await member.uploadBundle("main.js", [
    { path: "main.js", bytes: new Uint8Array(readFileSync(new URL("milestone-app.js", import.meta.url))) },
  ]);
  pass("Inicio de sesión como administrador y miembro, un workspace y un bundle");

  const apps = await Promise.all(
    (["container", "isolate"] as const).map(async (runtime) => {
      const app = await member.createApp(runtime, workspace.id, bundle.id, runtime);
      const kv = await member.createResource(workspace.id, "kv");
      const sql = await member.createResource(workspace.id, "sqlite");
      const notes = await member.createGrant(app.id, kv.id, "NOTES", ["get", "put"]);
      const db = await member.createGrant(app.id, sql.id, "DB", ["query", "exec"]);
      const pending = await member.createGrant(app.id, sql.id, "WRITE", ["exec"], "manual");
      const guest = await member.startApp(app.id);
      assert.equal(await member.invoke(guest.id, "ping", []), "pong");
      return { app, guest, notes, db, pending };
    }),
  );
  assert.ok(apps.every(({ app }) => app.bundleId === bundle.id));
  pass("El mismo bundle respondió pong como container e isolate");

  const conformance = [];
  for (const target of ["container", "isolate"]) {
    const { stdout }: { stdout: string } = await exec(process.execPath, [
      "packages/conformance/src/run.ts",
      target,
      "--internal-network",
      network,
    ]).catch((error) => {
      console.error(error.stdout, error.stderr);
      throw error;
    });
    const summary = stdout.trim().split("\n").at(-1);
    assert.match(summary ?? "", /\d+ pass, 0 fail, \d+ unproven/);
    const rows = [
      "net fetch-host-decoy",
      "net tcp-host-decoy",
      "net dns-host-decoy",
      "fs read-host-canary",
      "env host-secret-not-visible",
      "cap other-app-sees-nothing",
    ];
    for (const row of rows)
      assert.ok(
        stdout.split("\n").some((line) => line.startsWith(`PASS     ${row} `)),
        row,
      );
    conformance.push(summary);
  }
  pass(`Conformidad con controles de red, archivos, secretos y apps pares: ${conformance.join("; ")}`);

  for (const { app, guest } of apps) {
    assert.equal(await member.invoke(guest.id, "kv", ["put", "nota", app.runtime]), null);
    assert.equal(await member.invoke(guest.id, "kv", ["get", "nota"]), app.runtime);
    assert.equal(await member.invoke(guest.id, "sql", ["DB", "exec", "CREATE TABLE notes (body TEXT)"]), null);
    assert.deepEqual(await member.invoke(guest.id, "sql", ["DB", "query", "SELECT 1 AS n"]), [{ n: 1 }]);
  }
  pass("Ambas apps usaron sus grants kv y sqlite");

  const firstApp = apps[0];
  assert.ok(firstApp);
  const guest = firstApp.guest.id;
  const proposed = await member.invoke(guest, "sql", ["WRITE", "exec", "INSERT INTO notes VALUES ('aprobada')"]);
  assert.ok(proposed && typeof proposed === "object" && "pending" in proposed && typeof proposed.pending === "string");
  const actionId = proposed.pending;
  const select = () => member.invoke(guest, "sql", ["DB", "query", "SELECT body FROM notes"]);
  assert.deepEqual(await select(), []);
  assert.equal((await admin.decideAction(actionId, "approve")).state, "applied");
  assert.equal((await admin.decideAction(actionId, "approve")).state, "applied");
  assert.deepEqual(await select(), [{ body: "aprobada" }]);
  pass("La escritura esperó al administrador y solo se aplicó una vez, incluso al repetir la aprobación");

  await member.revokeGrant(firstApp.notes.id);
  await assert.rejects(async () => member.invoke(guest, "kv", ["get", "nota"]), /revocad|permiso|grant/i);
  pass("El grant kv revocado rechazó la siguiente llamada");

  for (const { guest } of apps) await member.stopProcess(guest.id);
  const token = await admin.createApiToken("milestone", 60);
  const cliEnv = { ...env, AGOS_URL: origin, AGOS_API_TOKEN: token.token };
  const agos = async (command: string) => {
    const { stdout } = await exec(process.execPath, ["packages/cli/src/agos.ts", "audit", command], { env: cliEnv });
    return JSON.parse(stdout);
  };
  const { verified } = await agos("verify");
  const events: AuditEvent[] = await agos("list");
  assert.equal(verified, events.length);
  const event = (kind: AuditEvent["kind"], id: string, detail?: object) => {
    assert.ok(
      events.some(
        (row) =>
          row.kind === kind &&
          row.subjectId === id &&
          Object.entries(detail ?? {}).every(
            ([key, value]) => (row.detail as Record<string, unknown>)?.[key] === value,
          ),
      ),
      `${kind} ${id}`,
    );
  };
  event("auth.sign_in", administrator.id);
  event("auth.sign_in", identity.id);
  event("workspace.create", workspace.id);
  event("bundle.upload", bundle.id);
  for (const { app, guest, notes, db, pending } of apps) {
    event("app.create", app.id);
    event("process.start", guest.id);
    event("process.stop", guest.id);
    for (const grant of [notes, db, pending]) event("grant.create", grant.id);
    event("capability.call", guest.id, { binding: "NOTES", method: "get", status: "done" });
    event("capability.call", guest.id, { binding: "DB", method: "query", status: "done" });
  }
  for (const state of ["proposed", "approved", "applying", "applied"] satisfies Action["state"][])
    event("action.transition", actionId, { to: state });
  const effects = events.filter(
    (row) => row.kind === "capability.effect.start" && (row.detail as { actionId?: string })?.actionId === actionId,
  );
  assert.equal(effects.length, 1);
  event("grant.revoke", firstApp.notes.id);
  event("capability.call", guest, { binding: "NOTES", method: "get", status: "error" });
  pass(`agos audit verify: ${verified} eventos en una cadena íntegra con los pasos del escenario`);
} finally {
  for (const socket of sockets) socket.terminate();
  kernel.kill();
  await exited;
  await issuer.close();
}
