import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import type { AppId, Identity, JsonValue } from "@ag-os/protocol";
import { sha256 } from "@ag-os/protocol";
import { createAppGateway } from "./app-gateway.ts";
import type { LiveEvent } from "./live-hub.ts";
import { Store, type StoreOptions } from "./store.ts";

const OLD = "https://old-issuer.test";
const NEW = "https://new-issuer.test";

function fixture(t: TestContext, origin: string, live?: StoreOptions["live"]) {
  const dir = mkdtempSync(join(homedir(), ".agos-app-access-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "control.sqlite");
  const store = new Store(file, live ? { live } : {});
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
  const session = (binding: string, at = origin) => {
    const code = store.appAccess.issueHandoff(owner, at, binding, 60_000) as string;
    const redeemed = store.appAccess.redeem(at, code, binding, 3_600_000);
    assert.equal(typeof redeemed, "object");
    return (redeemed as { value: string }).value;
  };
  return { file, store, org, routes, session, owner, app, bundle, place };
}

test("provider links and policies are scoped to one App, org, and current owner", (t) => {
  const origin = "https://notes.apps.example";
  const { store, org, owner, app, file, place, bundle } = fixture(t, origin);
  const access = store.appAccess;
  const provider = { id: "alt", key: "approved-client", label: "Alt" };
  access.configureProviders(org, new Map([[app.id, [provider]]]));
  const otherOrg = store.createOrg();
  const otherSession = store.identity.signIn(otherOrg, OLD, "owner", owner.email, "member", Date.now() + 10_000);
  const other = store.identity.authenticate(otherOrg, OLD, "session", otherSession);
  assert.ok(other);
  assert.equal(access.settings(other, app.id), undefined);
  assert.equal(access.startLink(other, app.id, provider.id, "the-browser"), undefined);
  const publication = access.route(origin);
  assert.ok(publication);
  const start = access.startLink(owner, app.id, provider.id, "the-browser");
  assert.ok(start);
  const code = new URL(start).searchParams.get("code");
  assert.ok(code);
  const attempt = access.spendLink(publication, code);
  assert.ok(attempt);
  const verified = { iss: NEW, sub: "verified" };
  const proof = access.verifyLink(publication, attempt, verified);
  assert.ok(proof);
  assert.equal(access.completeLink(other, app.id, proof, "the-browser"), false);
  assert.equal(access.completeLink(owner, app.id, proof, "the-browser"), true);
  assert.equal(access.changePolicy(owner, app.id, provider.id), true);
  const policy = access.policy(publication);
  const session = access.signIn(publication, policy, verified, 60_000);
  assert.equal(typeof session, "object");
  if (typeof session === "string") return;
  assert.equal(typeof access.authorize(origin, session.value), "object");

  const created = store.createApp(owner, "Nueva", place.id, bundle.id, "container");
  const createdOrigin = "https://new.apps.example";
  access.publish(
    org,
    new Map([
      [origin, app.id],
      [createdOrigin, created.id],
    ]),
  );
  const createdRoute = access.route(createdOrigin);
  assert.ok(createdRoute);
  assert.deepEqual(access.policy(createdRoute), { provider: null, version: 0 });

  const nextSession = store.identity.signIn(
    org,
    OLD,
    "next-owner",
    "other@example.test",
    "member",
    Date.now() + 10_000,
  );
  const next = store.identity.authenticate(org, OLD, "session", nextSession);
  assert.ok(next);
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  db.prepare("UPDATE workspace SET owner_id = ? WHERE org_id = ? AND id = ?").run(next.id, org, place.id);
  assert.equal(access.authorize(origin, session.value), "not_owner");
  assert.equal(access.signIn(publication, policy, verified, 60_000), "not_owner");
  assert.equal(access.changePolicy(owner, app.id, null), false);

  access.configureProviders(org, new Map());
  assert.equal(access.authorize(origin, session.value), "invalid");
  assert.equal(access.policy(publication).provider, provider.key, "removing the provider does not restore default");
  assert.equal(access.changePolicy(next, app.id, null), true);
  assert.equal(access.policy(publication).provider, null);
});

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
    live: store.live,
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

test("a failed audit insert keeps the App session when it ends", (t) => {
  const origin = "https://notes.apps.example";
  const { store, file, session } = fixture(t, origin);
  const value = session("the-browser");
  assert.equal(typeof store.appAccess.authorize(origin, value), "object");
  using db = new DatabaseSync(file);
  db.exec(`CREATE TRIGGER fail_session_end_audit BEFORE INSERT ON audit_event
    WHEN NEW.kind = 'app_session.end' BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`);
  assert.throws(() => store.appAccess.endSession(origin, value), /audit unavailable/);
  assert.equal(typeof store.appAccess.authorize(origin, value), "object");
});

/**
 * A Gateway stream of one App, as a tab on its origin holds it. With `withView`, the tab has opened the live view.
 * `closed` is whether the hub closed the connection.
 */
function gatewayStream(store: Store, owner: Identity, origin: string, value: string, app: AppId, withView = true) {
  const events: LiveEvent[] = [];
  let closed = false;
  const binding = { session: sha256(value), surface: "gateway" as const, origin, app };
  const stream = store.live.openStream(owner, binding, {
    send: (event) => void events.push(event),
    close() {
      closed = true;
    },
    sessionActive: () => typeof store.appAccess.authorize(origin, value) !== "string",
  });
  assert.equal(typeof stream, "object");
  const id = (stream as { id: string }).id;
  let live: string | undefined;
  if (withView) {
    const view = store.live.openView(id, owner, binding, app, () => ({ status: "allowed", level: "owner" }));
    assert.equal(typeof view, "object");
    live = (view as { id: string }).id;
  }
  return {
    events,
    ended: [{ type: "ended" as const, live: live as string, reason: "session_ended" as const }],
    closed: () => closed,
  };
}

test("an unpublish ends the live views of that App at once, after it commits, and a publish that rolls back ends none", (t) => {
  const origin = "https://notes.apps.example";
  const otherOrigin = "https://other.apps.example";
  const { store, org, owner, app, place, bundle, session } = fixture(t, origin, { limits: { streamsPerUser: 3 } });
  t.after(() => store.live.close());
  const other = store.createApp(owner, "Otra", place.id, bundle.id, "container");
  const both = new Map<string, AppId>([
    [origin, app.id],
    [otherOrigin, other.id],
  ]);
  store.appAccess.publish(org, both);
  const view = gatewayStream(store, owner, origin, session("a"), app.id);
  const empty = gatewayStream(store, owner, origin, session("empty"), app.id, false);
  const keptValue = session("kept", otherOrigin);
  assert.equal(typeof store.appAccess.authorize(otherOrigin, keptValue), "object", "control: authorized on its origin");
  const kept = gatewayStream(store, owner, otherOrigin, keptValue, other.id);
  const sink = { send() {}, close() {}, sessionActive: () => true };
  const again = (mark: string) =>
    store.live.openStream(owner, { session: sha256(mark), surface: "gateway", origin, app: app.id }, sink);
  // The slots are full, so another stream of this person is refused.
  assert.equal(again("full"), "limit");
  // The controls: the same routes again end nothing, and a publish that fails rolls the unpublish back with it.
  store.appAccess.publish(org, both);
  assert.throws(() => store.appAccess.publish(org, new Map([[otherOrigin, "missing" as AppId]])));
  assert.equal(store.appAccess.route(origin)?.appId, app.id);
  assert.equal(store.appAccess.route(otherOrigin)?.appId, other.id);
  assert.deepEqual(view.events, []);
  assert.equal(view.closed(), false);
  assert.equal(empty.closed(), false);
  assert.equal(kept.closed(), false);
  store.appAccess.publish(org, new Map([[otherOrigin, other.id]]));
  assert.deepEqual(view.events, [{ ...view.ended[0], reason: "unpublished" }]);
  assert.equal(view.closed(), true, "the stream closes and its slot is released");
  assert.equal(empty.closed(), true, "a stream with no view yet closes too");
  assert.deepEqual(empty.events, []);
  assert.equal(kept.closed(), false, "another App's stream stays open");
  assert.deepEqual(kept.events, []);
  assert.equal(typeof again("freed"), "object");
  assert.equal(typeof again("freed-too"), "object");
  assert.equal(again("over"), "limit", "the stream that stayed open still holds its slot");
});

test("a provider switch, an unlinked identity, and a removed provider end the live views of the App at once", (t) => {
  const origin = "https://notes.apps.example";
  const otherOrigin = "https://other.apps.example";
  const { store, org, owner, app, place, bundle, session } = fixture(t, origin, { limits: { streamsPerUser: 3 } });
  t.after(() => store.live.close());
  const access = store.appAccess;
  const other = store.createApp(owner, "Otra", place.id, bundle.id, "container");
  access.publish(
    org,
    new Map([
      [origin, app.id],
      [otherOrigin, other.id],
    ]),
  );
  const provider = { id: "alt", key: "approved-client", label: "Alt" };
  access.configureProviders(org, new Map([[app.id, [provider]]]));
  const keptValue = session("kept", otherOrigin);
  assert.equal(typeof store.appAccess.authorize(otherOrigin, keptValue), "object", "control: authorized on its origin");
  const kept = gatewayStream(store, owner, otherOrigin, keptValue, other.id);
  const sink = { send() {}, close() {}, sessionActive: () => true };
  const openAnother = (mark: string) =>
    store.live.openStream(owner, { session: sha256(mark), surface: "gateway", origin, app: app.id }, sink);

  // An unlink, even of an identity that was never linked, ends every App session of the App.
  let view = gatewayStream(store, owner, origin, session("a"), app.id);
  const empty = gatewayStream(store, owner, origin, session("empty"), app.id, false);
  assert.equal(openAnother("full"), "limit");
  // The control: a policy change to the policy in force changes nothing.
  assert.equal(access.changePolicy(owner, app.id, null), true);
  assert.deepEqual(view.events, []);
  assert.equal(view.closed(), false);
  assert.equal(access.unlink(owner, app.id, provider.id), true);
  assert.deepEqual(view.events, view.ended);
  assert.equal(view.closed(), true, "the stream closes and its slot is released");
  assert.equal(empty.closed(), true, "a stream with no view yet closes too");
  assert.deepEqual(empty.events, []);
  assert.equal(kept.closed(), false, "another App's stream stays open");
  const freed = openAnother("freed");
  const second = openAnother("second");
  assert.equal(typeof freed, "object");
  assert.equal(typeof second, "object");
  assert.equal(openAnother("over"), "limit");
  if (typeof freed === "object") store.live.closeStream(freed.id);
  if (typeof second === "object") store.live.closeStream(second.id);

  // A provider switch. A link alone ends nothing.
  view = gatewayStream(store, owner, origin, session("b"), app.id);
  const publication = access.route(origin);
  assert.ok(publication);
  const code = new URL(access.startLink(owner, app.id, provider.id, "the-browser") as string).searchParams.get("code");
  const attempt = access.spendLink(publication, code as string);
  assert.ok(attempt);
  const proof = access.verifyLink(publication, attempt, { iss: NEW, sub: "verified" });
  assert.equal(access.completeLink(owner, app.id, proof as string, "the-browser"), true);
  assert.deepEqual(view.events, []);
  assert.equal(view.closed(), false);
  assert.equal(access.changePolicy(owner, app.id, provider.id), true);
  assert.deepEqual(view.events, view.ended);
  assert.equal(view.closed(), true);
  assert.equal(kept.closed(), false);

  // A provider that the operator removes. The control: the same providers again end nothing.
  const signedIn = access.signIn(publication, access.policy(publication), { iss: NEW, sub: "verified" }, 60_000);
  assert.equal(typeof signedIn, "object");
  view = gatewayStream(store, owner, origin, (signedIn as { value: string }).value, app.id);
  access.configureProviders(org, new Map([[app.id, [provider]]]));
  assert.deepEqual(view.events, []);
  assert.equal(view.closed(), false);
  access.configureProviders(org, new Map());
  assert.deepEqual(view.events, view.ended);
  assert.equal(view.closed(), true);
  assert.equal(kept.closed(), false);
});
