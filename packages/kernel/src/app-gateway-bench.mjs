// Warm TTFB of the App Gateway against a private fixture route: same Caddy, App, container runtime process.
// Usage: node packages/kernel/src/app-gateway-bench.mjs   (needs Docker, caddy:2, node:26-alpine, ports 8443/7081/7082)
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
import { makeCerts, send, startProxy, waitFor } from "./tls-proxy.mjs";

const PORT = 8443;
const NOTES = `https://notes.apps.localhost:${PORT}`;
const ROUNDS = 5;
const PER_ROUND = 200;
const WARMUP = 100;
const BUDGET_MS = 25;
// Paced under the default 200 calls/s per-process limit, so both sides see the same unthrottled runtime.
const INTERVAL_MS = 10;
const dir = mkdtempSync(join(homedir(), ".agos-gateway-bench-"));
const workDir = join(dir, "runtime");
mkdirSync(workDir, { mode: 0o700 });
const ca = makeCerts(dir, ["notes.apps.localhost", "fixture.apps.localhost"]);
const store = new Store(join(dir, "control.sqlite"));
const kernel = new Kernel(store, { container: () => createContainerDriver({ runtime: "runc", workDir }) });
const servers = [];
const stopProxy = startProxy(
  dir,
  "agos-gateway-bench",
  { "notes.apps.localhost": 7081, "fixture.apps.localhost": 7082 },
  PORT,
);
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
  const config = { routes, port: 7081, sessionTtl: 3600 };
  const gateway = createAppGateway({
    access: store.appAccess,
    config,
    controlOrigin: "https://agos.localhost",
    run: ({ identity, publication }, method, args) => run(identity, publication.appId, method, args),
  });
  await listen((request, response) => void gateway.handle(request, response), 7081);
  // The fixture route: the same runner and process, no publication, session or ownership checks.
  await listen(async (_request, response) => {
    const body = JSON.stringify(await run(owner, app.id, "list", []));
    response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(body);
  }, 7082);
  const code = store.appAccess.issueHandoff(owner, NOTES, "bench", 60_000);
  const session = store.appAccess.redeem(NOTES, code, "bench", 3_600_000);
  const cookie = `__Host-agos_app=${session.value}`;

  const agent = new Agent({ keepAlive: true, maxSockets: 1, ca });
  const sides = {
    gateway: () => send(ca, `${NOTES}/.agos/api/list`, { headers: { cookie }, agent }),
    fixture: () => send(ca, `https://fixture.apps.localhost:${PORT}/`, { agent }),
  };
  await waitFor(async () => (await sides.fixture()).status === 200, "proxy");
  const probe = await sides.gateway();
  assert.equal(probe.status, 200, `gateway ${probe.status} ${probe.body}`);
  const calls = () => store.listAudit(org).filter((event) => event.kind === "capability.call").length;
  const results = { gateway: [], fixture: [] };
  let errors = 0;
  for (const side of ["gateway", "fixture"]) for (let i = 0; i < WARMUP; i++) await paced(sides[side]);
  const before = calls();
  for (let round = 0; round < ROUNDS; round++) {
    for (const side of round % 2 ? ["fixture", "gateway"] : ["gateway", "fixture"]) {
      const times = [];
      for (let i = 0; i < PER_ROUND; i++) {
        const reply = await paced(sides[side]);
        if (reply.status !== 200 || reply.body !== "[]") errors++;
        times.push(reply.ttfb);
      }
      results[side].push(times);
    }
  }
  const timed = calls() - before;
  agent.destroy();
  const rounds = results.gateway.map((times, i) => p95(times) - p95(results.fixture[i]));
  const added = median(rounds);
  console.log(
    `rounds ${ROUNDS} × ${PER_ROUND} requests per side, alternating order, after ${WARMUP} warmup each, one request per ${INTERVAL_MS} ms`,
  );
  console.log(`errors ${errors}; runtime calls in the timed loop ${timed} (expected ${2 * ROUNDS * PER_ROUND})`);
  for (const side of ["gateway", "fixture"]) {
    const perRound = results[side].map((times) => p95(times).toFixed(2)).join(" ");
    console.log(
      `${side} warm p95 TTFB ms per round: ${perRound}; pooled p95 ${p95(results[side].flat()).toFixed(2)}, p50 ${median(results[side].flat()).toFixed(2)}`,
    );
  }
  console.log(
    `added p95 per round ms: ${rounds.map((ms) => ms.toFixed(2)).join(" ")}; median ${added.toFixed(2)} (budget ${BUDGET_MS})`,
  );
  assert.equal(errors, 0);
  assert.equal(timed, 2 * ROUNDS * PER_ROUND);
  assert.ok(added <= BUDGET_MS, `added p95 ${added.toFixed(2)} ms is over ${BUDGET_MS} ms`);
} finally {
  for (const server of servers) server.close();
  await kernel.shutdown();
  await store.close();
  stopProxy();
  rmSync(dir, { recursive: true, force: true });
}
