// Warm App Gateway TTFB on one App with default and alternate sessions.
// Usage: node packages/kernel/src/app-gateway-bench.mjs   (needs Docker, caddy:2, node:26-alpine, ports 8443/7081)
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { Agent } from "node:https";
import { homedir } from "node:os";
import { join } from "node:path";
import { createContainerDriver } from "@ag-os/driver-container";
import { createAppGateway } from "./app-gateway.ts";
import { Kernel } from "./kernel.ts";
import { appRunner } from "./server.ts";
import { Store } from "./store.ts";
import { clientId, clientSecret, startIssuer } from "./test-issuer.ts";
import { cookieOf, makeCerts, send, startProxy, waitFor } from "./tls-proxy.mjs";

const PORT = 8443;
const NOTES = `https://notes.apps.localhost:${PORT}`;
const ROUNDS = 5;
const PER_ROUND = 200;
const WARMUP = 100;
const BUDGET_MS = 5;
// Paced under the default 200 calls/s per-process limit, so both sides see the same unthrottled runtime.
const INTERVAL_MS = 10;
const dir = mkdtempSync(join(homedir(), ".agos-gateway-bench-"));
const workDir = join(dir, "runtime");
mkdirSync(workDir, { mode: 0o700 });
const ca = makeCerts(dir, ["notes.apps.localhost"]);
const store = new Store(join(dir, "control.sqlite"));
const kernel = new Kernel(store, { container: () => createContainerDriver({ runtime: "runc", workDir }) });
const servers = [];
const stopProxy = startProxy(dir, "agos-gateway-bench", { "notes.apps.localhost": 7081 }, PORT);
const p95 = (values) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];
const paced = async (call) => {
  const started = performance.now();
  const reply = await call();
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, INTERVAL_MS - (performance.now() - started))));
  return reply;
};
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const listen = (handler, port) =>
  new Promise((resolve) => {
    const server = createServer(handler).listen(port, "127.0.0.1", resolve);
    servers.push(server);
  });

const provider = await startIssuer();
try {
  const org = store.createOrg();
  const issuer = "https://issuer.test";
  const value = store.identity.signIn(org, issuer, "owner", "owner@example.test", "member", Date.now() + 3_600_000);
  const owner = store.identity.authenticate(org, issuer, "session", value);
  const place = store.createWorkspace(owner, "Taller");
  const bytes = readFileSync(new URL("./gateway-app.js", import.meta.url));
  const bundle = store.uploadBundle(owner, "main.js", [{ path: "main.js", bytes }]);
  const app = store.createApp(owner, "Notas", place.id, bundle.id, "container");
  const resource = store.createResource(owner, place.id, "kv");
  store.createGrant(owner, app.id, resource.id, "NOTES", ["get", "put"]);
  const routes = new Map([[NOTES, app.id]]);
  store.appAccess.publish(org, routes);
  const run = appRunner(kernel);
  const approved = {
    id: "alt",
    label: "Alt",
    key: "alt",
    issuer: new URL(provider.issuer),
    clientId,
    clientSecret,
    allowLoopbackHttp: true,
    tokenAuthMethod: undefined,
  };
  const providers = new Map([[app.id, [approved]]]);
  const access = store.appAccess;
  access.configureProviders(org, providers);
  const config = { routes, port: 7081, sessionTtl: 3600, providers };
  const gateway = createAppGateway({
    access: store.appAccess,
    config,
    controlOrigin: "https://agos.localhost",
    run: ({ identity, publication }, method, args) => run(identity, publication.appId, method, args),
    live: store.live,
  });
  await listen((request, response) => void gateway.handle(request, response), 7081);
  const agent = new Agent({ keepAlive: true, maxSockets: 1, ca });
  const finish = async (login) => {
    assert.equal(login.status, 303);
    const callback = (await fetch(login.headers.location, { redirect: "manual" })).headers.get("location");
    return send(ca, callback, { headers: { cookie: cookieOf(login, "__Host-agos_app_oidc") }, agent });
  };
  await waitFor(async () => (await send(ca, NOTES, { agent })).status === 303, "proxy");
  provider.signInAs(owner.email);
  const link = await finish(await send(ca, access.startLink(owner, app.id, "alt", "bench"), { agent }));
  assert.equal(link.status, 303);
  const proof = new URLSearchParams(new URL(link.headers.location).hash.slice(1)).get("link");
  assert.ok(access.completeLink(owner, app.id, proof, "bench"));
  const startSide = async (side) => {
    assert.ok(access.changePolicy(owner, app.id, side === "default" ? null : "alt"));
    if (side === "alternate") {
      const done = await finish(await send(ca, NOTES, { agent }));
      assert.equal(done.status, 303);
      const cookie = cookieOf(done, "__Host-agos_app");
      assert.ok(cookie);
      return cookie;
    }
    const code = access.issueHandoff(owner, NOTES, "bench", 60_000);
    const session = access.redeem(NOTES, code, "bench", 3_600_000);
    assert.equal(typeof session, "object");
    return `__Host-agos_app=${session.value}`;
  };
  const calls = () => store.listAudit(org).filter((event) => event.kind === "capability.call").length;
  const results = { default: [], alternate: [] };
  let timed = 0;
  let providerCalls = 0;
  let errors = 0;
  for (let round = 0; round < ROUNDS; round++) {
    for (const side of round % 2 ? ["alternate", "default"] : ["default", "alternate"]) {
      const cookie = await startSide(side);
      const read = () => send(ca, `${NOTES}/.agos/api/list`, { headers: { cookie }, agent });
      const count = provider.requests();
      for (let i = 0; i < WARMUP; i++) await paced(read);
      const before = calls();
      const times = [];
      for (let i = 0; i < PER_ROUND; i++) {
        const reply = await paced(read);
        if (reply.status !== 200 || reply.body !== "[]") errors++;
        times.push(reply.ttfb);
      }
      timed += calls() - before;
      providerCalls += provider.requests() - count;
      results[side].push(times);
    }
  }
  agent.destroy();
  const rounds = results.alternate.map((times, i) => p95(times) - p95(results.default[i]));
  const added = p95(results.alternate.flat()) - p95(results.default.flat());
  console.log(
    `rounds ${ROUNDS} × ${PER_ROUND} requests per side, alternating order, after ${WARMUP} warmup per side per round, one request per ${INTERVAL_MS} ms`,
  );
  console.log(
    `errors ${errors}; runtime calls in the timed loop ${timed} (expected ${2 * ROUNDS * PER_ROUND}); provider calls after sign-in ${providerCalls}`,
  );
  for (const side of ["default", "alternate"]) {
    const perRound = results[side].map((times) => p95(times).toFixed(2)).join(" ");
    console.log(
      `${side} warm p95 TTFB ms per round: ${perRound}; pooled p95 ${p95(results[side].flat()).toFixed(2)}, p50 ${median(results[side].flat()).toFixed(2)}`,
    );
  }
  console.log(
    `added p95 per round ms: ${rounds.map((ms) => ms.toFixed(2)).join(" ")}; pooled ${added.toFixed(2)} (budget ${BUDGET_MS})`,
  );
  assert.equal(errors, 0);
  assert.equal(timed, 2 * ROUNDS * PER_ROUND);
  assert.equal(providerCalls, 0);
  assert.ok(added <= BUDGET_MS, `added p95 ${added.toFixed(2)} ms is over ${BUDGET_MS} ms`);
} finally {
  for (const server of servers) server.close();
  await kernel.shutdown();
  await store.close();
  await provider.close();
  stopProxy();
  rmSync(dir, { recursive: true, force: true });
}
