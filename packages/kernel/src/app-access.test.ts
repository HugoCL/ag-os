import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import type { AppId, JsonValue } from "@ag-os/protocol";
import { createAppGateway } from "./app-gateway.ts";
import { Store } from "./store.ts";

const OLD = "https://old-issuer.test";
const NEW = "https://new-issuer.test";

function fixture(t: TestContext, origin: string) {
  const dir = mkdtempSync(join(homedir(), ".agos-app-access-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "control.sqlite");
  const store = new Store(file);
  const org = store.createOrg();
  const value = store.identity.signIn(org, OLD, "owner", "owner@example.test", "member", Date.now() + 3_600_000);
  const owner = store.identity.authenticate(org, OLD, "session", value);
  assert.ok(owner);
  const place = store.createWorkspace(owner, "Taller");
  const bundle = store.uploadBundle(owner, "main.js", [
    { path: "main.js", bytes: Buffer.from("export default class {}") },
  ]);
  const app = store.createApp(owner, "Notas", place.id, bundle.id, "container");
  const routes = new Map<string, AppId>([[origin, app.id]]);
  store.appAccess.publish(org, routes);
  const session = (binding: string) => {
    const code = store.appAccess.issueHandoff(owner, origin, binding, 60_000) as string;
    const redeemed = store.appAccess.redeem(origin, code, binding, 3_600_000);
    assert.equal(typeof redeemed, "object");
    return (redeemed as { value: string }).value;
  };
  return { file, store, org, routes, session };
}

test("an App session from a provider the kernel no longer trusts stops opening the App", (t) => {
  const origin = "https://notes.apps.example";
  const { store, org, session } = fixture(t, origin);
  const kept = session("a");
  store.appAccess.trustIssuer(org, OLD);
  assert.equal(typeof store.appAccess.authorize(origin, kept), "object", "control: same provider keeps the session");
  store.appAccess.trustIssuer(org, NEW);
  assert.equal(store.appAccess.authorize(origin, kept), "invalid");
});

test("a write whose App session ends while its body is still arriving never reaches the App", async (t) => {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = (server.address() as AddressInfo).port;
  const origin = `http://notes.apps.localhost:${port}`;
  const { file, store, routes, session } = fixture(t, origin);
  const calls: string[] = [];
  const gateway = createAppGateway({
    access: store.appAccess,
    config: { routes, port, sessionTtl: 3600 },
    controlOrigin: "http://agos.localhost",
    run: async (_grant, method) => {
      calls.push(method);
      return [] as JsonValue;
    },
  });
  server.on("request", (req, res) => void gateway.handle(req, res));
  const add = async (value: string, revoke: boolean) => {
    const req = request({
      host: "127.0.0.1",
      port,
      method: "POST",
      path: "/.agos/api/add",
      headers: {
        host: `notes.apps.localhost:${port}`,
        origin,
        cookie: `agos_app=${value}`,
        "content-type": "application/json",
      },
    });
    const reply = once(req, "response");
    req.write('{"text":"una ');
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (revoke) store.appAccess.endSession(origin, value);
    req.end('nota"}');
    const [res] = (await reply) as [import("node:http").IncomingMessage];
    res.resume();
    return res.statusCode;
  };
  assert.equal(await add(session("a"), false), 200, "control: the same write without revocation runs");
  assert.deepEqual(calls, ["add"]);
  const refusals = () =>
    new DatabaseSync(file).prepare("SELECT count(*) AS n FROM audit_event WHERE kind = 'app_access.refused'").get()?.n;
  assert.equal(refusals(), 0);
  assert.equal(await add(session("b"), true), 401);
  assert.deepEqual(calls, ["add"]);
  assert.equal(refusals(), 1);
});
