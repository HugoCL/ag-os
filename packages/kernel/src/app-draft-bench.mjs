import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createContainerDriver } from "@ag-os/driver-container";
import { api, checkedJson, identityEnv, memberEmail, ownerEmail, signIn, spec } from "./app-draft-live.mjs";
import { compileChecklist } from "./app-drafts.ts";
import { createChatSources } from "./chat-sources.ts";
import { Kernel } from "./kernel.ts";
import { createOidc, identityConfig } from "./oidc.ts";
import { appRunner } from "./server.ts";
import { createShell } from "./shell-http.ts";
import { Store } from "./store.ts";
import { startIssuer } from "./test-issuer.ts";

const WARMUP = 3;
const SAMPLES = 30;
const BUDGET_MS = 300;
const measureInstall = process.argv.includes("--blueprints");
const p95 = (values) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];
const dir = mkdtempSync(join(homedir(), ".agos-draft-bench-"));
const workDir = join(dir, "runtime");
mkdirSync(workDir, { mode: 0o700 });
const dbFile = join(dir, "control.sqlite");
const store = new Store(dbFile);
const kernel = new Kernel(store, { container: () => createContainerDriver({ runtime: "runc", workDir }) });
const issuer = await startIssuer();
const server = createServer().listen(0, "127.0.0.1");
await once(server, "listening");
const origin = `http://127.0.0.1:${server.address().port}`;

try {
  const org = store.localOrg();
  const shell = createShell(
    origin,
    store,
    appRunner(kernel),
    undefined,
    createChatSources(store.chats, undefined),
    true,
  );
  const oidc = await createOidc(identityConfig(identityEnv(origin, issuer.issuer)), store.identity, org, shell.signOut);
  server.on("request", (request, response) => {
    void shell.handle(request, response, oidc).catch(() => response.writeHead(500).end());
  });
  const cookie = await signIn(origin, ownerEmail);
  const owner = oidc.authenticate({ kind: "session", value: cookie.slice("agos_session=".length) });
  const request = api(origin, cookie);
  const chat = store.chats.createChat(owner, {});
  const compiled = compileChecklist(spec);
  const expected = { title: spec.title, items: spec.items.map((text) => ({ text, done: false })) };
  using db = new DatabaseSync(dbFile, { readOnly: true });

  let install;
  if (measureInstall) {
    const memberCookie = await signIn(origin, memberEmail);
    const member = oidc.authenticate({ kind: "session", value: memberCookie.slice("agos_session=".length) });
    const recipient = api(origin, memberCookie);
    const { id: workspaceId } = store.chats.ensureWorkspace(member);
    const { draftId } = store.appDrafts.create(owner, chat.id, spec);
    const { appId } = await checkedJson(await request(`drafts/${draftId}/confirm`, {}));
    const { version } = await checkedJson(await request(`apps/${appId}/blueprint`));
    const { id } = await checkedJson(await request(`apps/${appId}/blueprint`, { email: memberEmail, version }), 201);
    install = async () => {
      const requestId = randomUUID();
      const start = performance.now();
      const { appId } = await checkedJson(
        await recipient(`shared-blueprints/${id}/install`, { workspaceId, requestId }),
      );
      const view = await checkedJson(await recipient(`apps/${appId}`));
      const elapsed = performance.now() - start;
      assert.deepEqual(view, { title: spec.title, items: [], capacity: 20 });
      const process = db.prepare("SELECT id FROM process WHERE org_id = ? AND app_id = ?").get(org, appId);
      await kernel.stopProcess(member, process.id);
      return elapsed;
    };
  }

  async function confirmation() {
    const { draftId } = store.appDrafts.create(owner, chat.id, spec);
    const start = performance.now();
    const { appId } = await checkedJson(await request(`drafts/${draftId}/confirm`, {}));
    const view = await checkedJson(await request(`apps/${appId}`));
    const elapsed = performance.now() - start;
    assert.deepEqual(view, { ...expected, capacity: 20 });
    const process = db.prepare("SELECT id FROM process WHERE org_id = ? AND app_id = ?").get(org, appId);
    await kernel.stopProcess(owner, process.id);
    return elapsed;
  }

  async function direct() {
    const start = performance.now();
    const bundle = store.uploadBundle(owner, compiled.entry, compiled.files, chat.workspaceId);
    const app = store.createApp(owner, spec.title, chat.workspaceId, bundle.id, "container");
    const resource = store.createResource(owner, chat.workspaceId, "kv");
    store.createGrant(owner, app.id, resource.id, "ITEMS", ["get", "put"]);
    const process = await kernel.startApp(owner, app.id);
    const view = await kernel.invoke(owner, process.id, "view", []);
    const elapsed = performance.now() - start;
    assert.deepEqual(view, expected);
    await kernel.stopProcess(owner, process.id);
    return elapsed;
  }

  const times = { confirmation: [], direct: [], ...(install && { install: [] }) };
  const sides = { confirmation, direct, ...(install && { install }) };
  const order = Object.keys(sides);
  for (let sample = 0; sample < WARMUP; sample++) {
    for (const side of order) await sides[side]();
  }
  for (let sample = 0; sample < SAMPLES; sample++) {
    const first = sample % order.length;
    for (const side of [...order.slice(first), ...order.slice(0, first)]) times[side].push(await sides[side]());
  }
  const added = p95(times.confirmation) - p95(times.direct);
  for (const [side, values] of Object.entries(times)) {
    console.log(
      `${side}: p95 ${p95(values).toFixed(1)} ms (range ${Math.min(...values).toFixed(1)}–${Math.max(...values).toFixed(1)} ms)`,
    );
  }
  console.log(
    `Added p95: ${added.toFixed(1)} ms (budget ${BUDGET_MS} ms; ${SAMPLES} successful cold processes per side, prebuilt image)`,
  );
  assert.ok(added <= BUDGET_MS);
} finally {
  await new Promise((resolve) => server.close(resolve));
  await kernel.shutdown();
  await store.close();
  await issuer.close();
  rmSync(dir, { recursive: true, force: true });
}
