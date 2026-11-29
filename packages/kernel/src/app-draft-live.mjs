import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { clientId, clientSecret, startIssuer } from "./test-issuer.ts";
import { startModelFixture } from "./test-model.ts";

export const ownerEmail = "owner@example.test";
export const memberEmail = "member@example.test";
export const brief = "Crea una app de lista para la mudanza";
export const spec = {
  version: 1,
  kind: "checklist",
  title: "Lista de mudanza",
  items: ["Reserva el transporte", "Consigue cajas"],
};

export function identityEnv(origin, issuer) {
  return {
    AGOS_DEV_OIDC_HTTP: "1",
    AGOS_OIDC_ISSUER: issuer,
    AGOS_OIDC_CLIENT_ID: clientId,
    AGOS_OIDC_CLIENT_SECRET: clientSecret,
    AGOS_OIDC_REDIRECT_URI: `${origin}/auth/callback`,
    AGOS_ALLOWED_ORIGINS: origin,
  };
}

export async function signIn(origin, email) {
  const cookie = (response) =>
    response.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .find((value) => !value.endsWith("="));
  const login = await fetch(`${origin}/auth/login`, { redirect: "manual" });
  assert.equal(login.status, 303);
  const authorize = new URL(login.headers.get("location"));
  authorize.searchParams.set("test_email", email);
  const accepted = await fetch(authorize, { redirect: "manual" });
  assert.equal(accepted.status, 303);
  const callback = await fetch(accepted.headers.get("location"), { headers: { cookie: cookie(login) } });
  assert.equal(callback.status, 200);
  const session = cookie(callback);
  assert.match(session, /^agos_session=/);
  return session;
}

export function api(origin, cookie) {
  return (path, body) =>
    fetch(`${origin}/shell/api/${path}`, {
      headers: body === undefined ? { cookie } : { cookie, origin, "content-type": "application/json" },
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    });
}

export async function checkedJson(response, status = 200) {
  assert.equal(response.status, status, `${response.url}: HTTP ${response.status}`);
  return response.json();
}

export async function liveFixture(port = Number(process.env.AGOS_DRAFT_LIVE_PORT ?? 7093)) {
  const dir = mkdtempSync(join(homedir(), ".agos-draft-live-"));
  const issuer = await startIssuer();
  const model = await startModelFixture();
  const origin = `http://127.0.0.1:${port}`;
  let child;
  let exited;
  async function stop() {
    if (!child) return;
    child.kill("SIGTERM");
    await exited;
    child = undefined;
  }
  async function start() {
    child = spawn(process.execPath, [new URL("./main.ts", import.meta.url).pathname], {
      env: {
        ...process.env,
        ...identityEnv(origin, issuer.issuer),
        AGOS_STATE_DIR: dir,
        AGOS_PORT: String(port),
        AGOS_MODEL_ENDPOINT: model.endpoint,
        AGOS_MODEL_NAME: "draft-fixture",
        AGOS_MODEL_TOOLS: "display-ui,app-draft",
      },
      stdio: ["ignore", "pipe", "inherit"],
    });
    exited = once(child, "exit");
    const [first] = await Promise.race([once(child.stdout, "data"), exited.then(() => [])]);
    assert.match(String(first), /Kernel en ws:/);
  }
  async function close() {
    await stop();
    await model.close();
    await issuer.close();
    rmSync(dir, { recursive: true, force: true });
  }
  try {
    await start();
    return {
      origin,
      issuer,
      close,
      restart: async () => {
        await stop();
        await start();
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

async function run() {
  const fixture = await liveFixture();
  try {
    const { origin } = fixture;
    const owner = api(origin, await signIn(origin, ownerEmail));
    const member = api(origin, await signIn(origin, memberEmail));
    async function propose() {
      const { chat } = await checkedJson(await owner("chats", {}), 201);
      const turn = await owner(`chats/${chat.id}/messages`, { prompt: brief, requestId: randomUUID() });
      assert.equal(turn.status, 200);
      assert.match(await turn.text(), /"tool-output-available"/);
      const { drafts } = await checkedJson(await owner(`chats/${chat.id}`));
      assert.equal(drafts.length, 1);
      assert.equal(drafts[0].state, "previewed");
      assert.deepEqual(drafts[0].spec, spec);
      return { chatId: chat.id, draftPath: `drafts/${drafts[0].id}` };
    }
    const cancelled = await propose();
    assert.deepEqual(await checkedJson(await owner("apps")), { apps: [] });
    assert.equal((await owner(`${cancelled.draftPath}/cancel`, {})).status, 204);
    assert.equal((await owner(`${cancelled.draftPath}/confirm`, {})).status, 409);
    console.log("OK draft from blank chat previewed without an App; cancel prevented confirmation");

    const next = await propose();
    const { appId } = await checkedJson(await owner(`${next.draftPath}/confirm`, {}));
    assert.deepEqual(await checkedJson(await owner(`${next.draftPath}/confirm`, {})), { appId });
    assert.deepEqual(await checkedJson(await owner("apps")), { apps: [{ id: appId, name: spec.title }] });
    const path = `apps/${appId}`;
    const view = await checkedJson(await owner(path));
    assert.deepEqual(
      view.items,
      spec.items.map((text) => ({ text, done: false })),
    );
    const changed = await checkedJson(await owner(`${path}/toggle`, { index: 0, done: true }));
    assert.equal(changed.items[0].done, true);
    console.log("OK confirmation created one App; the container read the checklist and checked off an item");

    await fixture.restart();
    assert.deepEqual(await checkedJson(await owner(path)), changed);
    console.log("OK checked item persisted after restarting the kernel and container");
    for (const [route, body] of [[`chats/${next.chatId}`], [`${next.draftPath}/confirm`, {}], [path]]) {
      assert.equal((await member(route, body)).status, 404);
    }
    console.log("OK a second member received 404 for chat, draft confirmation, and App");
  } finally {
    await fixture.close();
  }
}

if (import.meta.main) await run();
