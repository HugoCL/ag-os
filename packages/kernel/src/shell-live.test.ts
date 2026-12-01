import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { AppId, Identity, JsonValue, RuntimeDriver } from "@ag-os/protocol";
import { GuestMethodNotFound } from "@ag-os/protocol";
import { Kernel } from "./kernel.ts";
import type { createOidc } from "./oidc.ts";
import { appRunner } from "./server.ts";
import { createShell } from "./shell-http.ts";
import { Store, type StoreOptions } from "./store.ts";

type Oidc = Awaited<ReturnType<typeof createOidc>>;
type Frame = { event: string; data: Record<string, string>; raw: string };

type Holds = { view: Promise<void> | undefined; spawnFails?: boolean };

/** The checklist template runs as the guest shim would run it. A test can hold the next `view` in flight. */
function checklistDriver(holds: Holds): RuntimeDriver {
  return {
    runtime: "container",
    async spawn(spec, calls) {
      if (holds.spawnFails) throw new Error("El runtime no responde.");
      const { promise, resolve } = Promise.withResolvers<"stopped">();
      const current = new AsyncLocalStorage<string>();
      const bytes = spec.bundle.files.get(spec.bundle.entry);
      assert.ok(bytes);
      const { default: App } = await import(`data:text/javascript;base64,${Buffer.from(bytes).toString("base64")}`);
      const call = async (method: string, args: JsonValue[]) => {
        const result = await calls.call(current.getStore() as string, "ITEMS", method, args);
        if (result.status !== "done") throw new Error(result.status === "error" ? result.message : "pending");
        return result.value;
      };
      const checklist = new App({
        ITEMS: { get: (...args: JsonValue[]) => call("get", args), put: (...args: JsonValue[]) => call("put", args) },
      });
      return {
        exited: promise,
        invoke: (invocation, method, args) =>
          current.run(invocation, async () => {
            if (method === "init") throw new GuestMethodNotFound();
            const hold = method === "view" ? holds.view : undefined;
            if (hold) await hold;
            return checklist[method](...args);
          }),
        stop: async () => resolve("stopped"),
      };
    },
    async shutdown() {},
  };
}

/** Reads one server-sent event stream, as a browser tab would. */
async function openStream(url: string, headers: Record<string, string>) {
  const controller = new AbortController();
  const response = await fetch(url, { headers, signal: controller.signal });
  const frames: Frame[] = [];
  let closed = false;
  if (response.status === 200 && response.body) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    void (async () => {
      for (;;) {
        const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }));
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
          const raw = buffer.slice(0, end + 2);
          buffer = buffer.slice(end + 2);
          const event = /^event: (.*)$/m.exec(raw)?.[1];
          const data = /^data: (.*)$/m.exec(raw)?.[1];
          if (event && data) frames.push({ event, data: JSON.parse(data), raw });
        }
      }
      closed = true;
    })();
  } else {
    await response.body?.cancel();
  }
  async function until(check: () => boolean, ms: number) {
    for (const end = Date.now() + ms; Date.now() < end && !check(); ) await sleep(5);
    return check();
  }
  let cursor = 0;
  return {
    status: response.status,
    frames,
    /** The next event of this name that this reader has not taken, waiting for it. */
    async next(event: string, ms = 2_000) {
      const find = () => frames.findIndex((frame, index) => index >= cursor && frame.event === event);
      assert.ok(await until(() => find() >= 0, ms), `no ${event} event: ${JSON.stringify(frames.slice(cursor))}`);
      const index = find();
      cursor = index + 1;
      return frames[index] as Frame;
    },
    /** Events of one name that arrive during the wait. It takes every event that arrived. */
    async since(event: string, ms: number) {
      cursor = frames.length;
      await sleep(ms);
      const arrived = frames.slice(cursor).filter((frame) => frame.event === event);
      cursor = frames.length;
      return arrived;
    },
    get closed() {
      return closed;
    },
    waitClosed: (ms = 2_000) => until(() => closed, ms),
    close: () => controller.abort(),
  };
}

async function fixture(t: TestContext, options: StoreOptions = {}) {
  const dir = mkdtempSync(join(homedir(), ".agos-live-"));
  const file = join(dir, "control.sqlite");
  const holds: Holds = { view: undefined };
  const store = new Store(file, {
    freeDiskFraction: () => 1,
    ...options,
    live: { windowMs: 25, sweepMs: 25, ...options.live },
  });
  const db = new DatabaseSync(file);
  const kernel = new Kernel(store, { container: () => checklistDriver(holds) });
  const org = store.createOrg();
  const sessions = new Map<string, Identity>();
  /** A session is active while the test has not expired it and the store has not reached its deadline. */
  const active = (value: string) =>
    sessions.has(value) && store.identity.authenticate(org, "https://issuer.example", "session", value) !== undefined;
  const person = (name: string, lifetimeMs = 600_000) => {
    const value = store.identity.signIn(
      org,
      "https://issuer.example",
      name,
      `${name}@example.test`,
      "member",
      Date.now() + lifetimeMs,
    );
    const user = store.identity.authenticate(org, "https://issuer.example", "session", value);
    assert.ok(user);
    sessions.set(value, user);
    return { user, session: value, cookie: { cookie: `agos_session=${value}` } };
  };
  const oidc = {
    browserSession(request: IncomingMessage) {
      const value = /agos_session=([^;]+)/.exec(request.headers.cookie ?? "")?.[1];
      return value && active(value) ? value : undefined;
    },
    authenticate: ({ value }: { value: string }) => (active(value) ? sessions.get(value) : undefined),
    originAllowed: (request: IncomingMessage) => request.headers.origin === origin,
    sessionActive: active,
    handle: async (_request: IncomingMessage, response: ServerResponse) => response.writeHead(404).end(),
  } as unknown as Oidc;
  const server = createServer((request, response) => {
    void shell.handle(request, response, oidc).catch(() => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const shell = createShell(origin, store, appRunner(kernel), undefined, undefined as never, false);
  t.after(async () => {
    shell.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await kernel.shutdown();
    db.close();
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const ana = person("ana");
  const ben = person("ben");
  const workspace = store.createWorkspace(ana.user, "Mesa");
  const chat = store.chats.createChat(ana.user, { workspaceId: workspace.id });
  assert.ok(chat);
  function checklist(title: string): AppId {
    const draft = store.appDrafts.create(ana.user, chat?.id as string, {
      version: 1,
      kind: "checklist",
      title,
      items: ["Uno", "Dos"],
    });
    assert.ok(draft);
    const confirmed = store.appDrafts.confirm(ana.user, draft.draftId);
    assert.ok(typeof confirmed === "object");
    return confirmed.appId;
  }
  const appId = checklist("Lista");
  const request = (path: string, init: RequestInit & { headers?: Record<string, string> } = {}) =>
    fetch(new URL(path, origin), { redirect: "manual", ...init });
  const post = (path: string, body: unknown, who = ana, headers: Record<string, string> = {}) =>
    request(path, {
      method: "POST",
      headers: { ...who.cookie, origin, "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  return {
    server,
    store,
    kernel,
    shell,
    db,
    org,
    ana,
    ben,
    workspace,
    appId,
    checklist,
    holds,
    origin,
    request,
    post,
    person,
    expire: (who: { session: string }) => sessions.delete(who.session),
    stream: (who = ana, headers: Record<string, string> = {}) =>
      openStream(`${origin}/shell/api/live`, { ...who.cookie, ...headers }),
    open: (id: string, stream: string, who = ana) => post(`/shell/api/apps/${id}/live`, { stream }, who),
    view: (id: string, live?: string, who = ana) =>
      request(`/shell/api/apps/${id}${live ? `?live=${live}` : ""}`, { headers: who.cookie }),
    toggle: (id: string, index: number, done: boolean, who = ana) =>
      post(`/shell/api/apps/${id}/toggle`, { index, done }, who),
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** A tab with its stream and one live view that rendered once. */
async function tab(f: Fixture, id = f.appId, who = f.ana) {
  const stream = await f.stream(who);
  assert.equal(stream.status, 200);
  const first = await stream.next("stream");
  const opened = await f.open(id, first.data.id as string, who);
  assert.equal(opened.status, 200);
  const { live } = (await opened.json()) as { live: string };
  assert.equal((await f.view(id, live, who)).status, 200);
  return { stream, live, id: first.data.id as string };
}

test("the stream refuses a request with an Origin that is not allowed or a Sec-Fetch-Site that is not same-origin", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.stream(f.ana, { origin: "https://evil.example" })).status, 403);
  assert.equal((await f.stream(f.ana, { "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await f.stream(f.ana, { "sec-fetch-site": "same-site" })).status, 403);
  assert.equal((await f.stream({ cookie: {} } as never)).status, 401);
  // The controls: no Origin, as a browser sends on a same-origin GET, the allowed Origin, and `same-origin`.
  const plain = await f.stream();
  assert.equal(plain.status, 200);
  const allowed = await f.stream(f.ana, { origin: f.origin, "sec-fetch-site": "same-origin" });
  assert.equal(allowed.status, 200);
  plain.close();
  allowed.close();
});

test("the first event names a random stream id, and a push holds nothing but the live view id", async (t) => {
  const f = await fixture(t);
  const one = await f.stream();
  const two = await f.stream();
  const first = await one.next("stream");
  const second = await two.next("stream");
  assert.match(first.data.id as string, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(first.data.id, second.data.id);
  assert.deepEqual(Object.keys(first.data), ["id"]);
  const opened = await f.open(f.appId, first.data.id as string);
  const { live } = (await opened.json()) as { live: string };
  await f.view(f.appId, live);
  await f.toggle(f.appId, 0, true);
  const stale = await one.next("stale");
  assert.equal(stale.raw, `event: stale\ndata: ${JSON.stringify({ live })}\n\n`);
  one.close();
  two.close();
});

test("a stream id from another session opens no live view, and the session that opened the stream does", async (t) => {
  const f = await fixture(t);
  const stream = await f.stream(f.ana);
  const id = (await stream.next("stream")).data.id as string;
  const elsewhere = f.person("ana");
  const foreign = await f.open(f.appId, id, elsewhere);
  const unknown = await f.open(f.appId, "A".repeat(43));
  assert.equal(foreign.status, 404);
  assert.equal(unknown.status, 404);
  assert.deepEqual(await foreign.json(), await unknown.json());
  const opened = await f.open(f.appId, id);
  assert.equal(opened.status, 200);
  assert.match(((await opened.json()) as { live: string }).live, /^[0-9a-f-]{36}$/);
  assert.equal((await f.post(`/shell/api/apps/${f.appId}/live`, { stream: "short" })).status, 400);
  assert.equal(
    (await f.post(`/shell/api/apps/${f.appId}/live`, { stream: id }, f.ana, { origin: "https://evil.example" })).status,
    403,
  );
  stream.close();
});

test("a person opens a live view only of an App that the decision allows", async (t) => {
  const f = await fixture(t);
  const stream = await f.stream(f.ana);
  const id = (await stream.next("stream")).data.id as string;
  assert.equal((await f.open("00000000-0000-0000-0000-000000000000", id)).status, 404);
  const other = await f.stream(f.ben);
  const otherId = (await other.next("stream")).data.id as string;
  assert.equal((await f.open(f.appId, otherId, f.ben)).status, 404, "an App that is not hers");
  f.store.appAccess.publish(f.org, new Map([["https://lista.example", f.appId]]));
  assert.equal((await f.open(f.appId, id)).status, 403, "an App that an origin serves");
  stream.close();
  other.close();
});

test("a write from another tab, from the owner's invocation, and from another App refreshes the open view", async (t) => {
  const f = await fixture(t);
  const one = await tab(f);
  const two = await tab(f);
  assert.deepEqual(await one.stream.since("stale", 150), [], "a render and nothing else leaves the view alone");

  // Another tab toggles an item: both tabs get stale, the one that wrote too.
  assert.equal((await f.toggle(f.appId, 0, true)).status, 200);
  assert.equal((await one.stream.next("stale")).data.live, one.live);
  assert.equal((await two.stream.next("stale")).data.live, two.live);

  // The owner invokes a method with no browser, as the command line does.
  await f.view(f.appId, one.live);
  await f.view(f.appId, two.live);
  await f.kernel.runApp(f.ana.user, f.appId, "toggle", [1, true], {});
  assert.equal((await one.stream.next("stale")).data.live, one.live);
  assert.equal((await two.stream.next("stale")).data.live, two.live);

  // Another App holds a grant to the same resource and writes it.
  await f.view(f.appId, one.live);
  const sibling = f.checklist("Otra");
  const resource = f.db.prepare("SELECT resource_id AS id FROM capability_grant WHERE app_id = ?").get(f.appId)
    ?.id as string;
  f.store.createGrant(f.ana.user, sibling, resource as never, "SHARED", ["get", "put"]);
  const { process } = f.store.startProcess(f.ana.user, sibling);
  const written = await f.store.dispatch(f.org, process.id, "SHARED", "put", [
    "items",
    [{ text: "Nueva", done: false }],
  ]);
  assert.equal(written.status, "done");
  assert.equal((await one.stream.next("stale")).data.live, one.live);
  one.stream.close();
  two.stream.close();
});

test("a write that the last render did not read refreshes nothing, and the same live view still gets stale for one it did", async (t) => {
  const f = await fixture(t);
  const one = await tab(f);
  const sibling = f.checklist("Otra");
  // A resource that this App holds no grant to: the other App writes it.
  const unrelated = f.store.createResource(f.ana.user, f.workspace.id, "kv");
  f.store.createGrant(f.ana.user, sibling, unrelated.id, "OTHER", ["get", "put"]);
  const { process } = f.store.startProcess(f.ana.user, sibling);
  await f.store.dispatch(f.org, process.id, "OTHER", "put", ["k", 1]);
  assert.deepEqual(await one.stream.since("stale", 250), []);
  await f.toggle(f.appId, 0, true);
  assert.equal((await one.stream.next("stale")).data.live, one.live);
  one.stream.close();
});

test("a grant made while the view has not rendered refreshes it for writes to that resource", async (t) => {
  const f = await fixture(t);
  const sibling = f.checklist("Otra");
  const resource = f.store.createResource(f.ana.user, f.workspace.id, "kv");
  f.store.createGrant(f.ana.user, sibling, resource.id, "OTHER", ["get", "put"]);
  const { process } = f.store.startProcess(f.ana.user, sibling);
  const stream = await f.stream();
  const id = (await stream.next("stream")).data.id as string;
  const { live } = (await (await f.open(f.appId, id)).json()) as { live: string };
  // The control: before the grant, the other App's write to the resource refreshes nothing.
  await f.store.dispatch(f.org, process.id, "OTHER", "put", ["k", 1]);
  assert.deepEqual(await stream.since("stale", 250), []);
  // The grant refreshes the view, and its reload fails before it renders: here, it never loads.
  f.store.createGrant(f.ana.user, f.appId, resource.id, "SHARED", ["get", "put"]);
  assert.equal((await stream.next("stale")).data.live, live);
  await f.store.dispatch(f.org, process.id, "OTHER", "put", ["k", 2]);
  assert.equal((await stream.next("stale")).data.live, live);
  stream.close();
});

test("a view that loads with the live view id of another session loads without refresh and changes nothing", async (t) => {
  const f = await fixture(t);
  const sibling = f.checklist("Otra");
  const resource = f.db.prepare("SELECT resource_id AS id FROM capability_grant WHERE app_id = ?").get(f.appId)
    ?.id as string;
  f.store.createGrant(f.ana.user, sibling, resource as never, "SHARED", ["get", "put"]);
  const { process } = f.store.startProcess(f.ana.user, sibling);
  const stream = await f.stream();
  const id = (await stream.next("stream")).data.id as string;
  const { live } = (await (await f.open(f.appId, id)).json()) as { live: string };
  // The same person in another session names the id of the first one. It is ignored, and the view loads.
  const elsewhere = f.person("ana");
  assert.equal((await f.view(f.appId, live, elsewhere)).status, 200);
  // That load started the App's process, a write of the App itself. Its push is not what this test checks.
  await stream.since("stale", 150);
  // The live view has not rendered, so it still reads the whole App: another App's write to a resource that this App
  // holds a grant to refreshes it, whatever key it wrote.
  await f.store.dispatch(f.org, process.id, "SHARED", "put", ["k", 1]);
  assert.equal((await stream.next("stale")).data.live, live);
  // The control: once a load of the session that opened it renders, a key that the render did not read does not.
  assert.equal((await f.view(f.appId, live)).status, 200);
  await f.store.dispatch(f.org, process.id, "SHARED", "put", ["k", 2]);
  assert.deepEqual(await stream.since("stale", 250), []);
  stream.close();
});

test("an App whose process cannot start pushes no stale to its live view, so the view does not retry on its own", async (t) => {
  const f = await fixture(t);
  const stream = await f.stream();
  const id = (await stream.next("stream")).data.id as string;
  const { live } = (await (await f.open(f.appId, id)).json()) as { live: string };
  f.holds.spawnFails = true;
  assert.equal((await f.view(f.appId, live)).status, 502);
  assert.deepEqual(await stream.since("stale", 250), [], "a start that failed changed nothing the view shows");
  // The control: once the process can start, a load renders and a write still pushes `stale` to the same live view.
  f.holds.spawnFails = false;
  assert.equal((await f.view(f.appId, live)).status, 200);
  assert.deepEqual(await stream.since("stale", 150), []);
  assert.equal((await f.toggle(f.appId, 0, true)).status, 200);
  assert.equal((await stream.next("stale")).data.live, live);
  stream.close();
});

test("a process that another caller starts refreshes an open live view, with no write after it", async (t) => {
  const f = await fixture(t);
  const one = await tab(f);
  const running = f.db.prepare("SELECT id FROM process WHERE app_id = ? AND state = 'running'").get(f.appId)?.id;
  assert.ok(running);
  await f.kernel.stopProcess(f.ana.user, running);
  await one.stream.since("stale", 150);
  // Another caller, as the CLI would, starts the App's process again. Nothing writes after the start.
  await f.kernel.startApp(f.ana.user, f.appId);
  assert.equal((await one.stream.next("stale")).data.live, one.live);
  one.stream.close();
});

test("a write that commits while the view renders refreshes it once, as soon as the render ends", async (t) => {
  const f = await fixture(t);
  const one = await tab(f);
  const sibling = f.checklist("Otra");
  const resource = f.db.prepare("SELECT resource_id AS id FROM capability_grant WHERE app_id = ?").get(f.appId)
    ?.id as string;
  f.store.createGrant(f.ana.user, sibling, resource as never, "SHARED", ["get", "put"]);
  const { process } = f.store.startProcess(f.ana.user, sibling);
  await one.stream.since("stale", 100);
  const gate = Promise.withResolvers<void>();
  f.holds.view = gate.promise;
  const render = f.view(f.appId, one.live);
  await sleep(50);
  await f.store.dispatch(f.org, process.id, "SHARED", "put", ["items", [{ text: "Durante", done: false }]]);
  assert.deepEqual(await one.stream.since("stale", 150), [], "no push while the render is in flight");
  f.holds.view = undefined;
  gate.resolve();
  assert.equal((await render).status, 200);
  assert.equal((await one.stream.next("stale", 1_000)).data.live, one.live);
  assert.deepEqual(await one.stream.since("stale", 200), [], "exactly one");
  one.stream.close();
});

test("a cold first open pushes no stale, and the next write pushes one", async (t) => {
  const f = await fixture(t);
  const stream = await f.stream();
  const id = (await stream.next("stream")).data.id as string;
  const { live } = (await (await f.open(f.appId, id)).json()) as { live: string };
  // The process starts for this render and its start writes to the whole App before the render reads.
  assert.equal((await f.view(f.appId, live)).status, 200);
  assert.deepEqual(await stream.since("stale", 250), []);
  await f.toggle(f.appId, 1, true);
  assert.equal((await stream.next("stale")).data.live, live);
  stream.close();
});

test("a publish ends the live views of that App only, and the Shell then refuses the view", async (t) => {
  const f = await fixture(t);
  const other = f.checklist("Otra");
  const stream = await f.stream();
  const id = (await stream.next("stream")).data.id as string;
  const { live } = (await (await f.open(f.appId, id)).json()) as { live: string };
  const kept = (await (await f.open(other, id)).json()) as { live: string };
  f.store.appAccess.publish(f.org, new Map([["https://lista.example", f.appId]]));
  const ended = await stream.next("ended");
  assert.deepEqual(ended.data, { live, reason: "published" });
  assert.equal((await f.view(f.appId, live)).status, 403);
  assert.equal(stream.closed, false);
  assert.equal((await f.view(other, kept.live)).status, 200);
  assert.deepEqual(await stream.since("ended", 100), []);
  stream.close();
});

test("a logout ends the live views of that session at once and closes its streams, and no other session's", async (t) => {
  const f = await fixture(t);
  const one = await tab(f);
  const two = await tab(f);
  const elsewhere = f.person("ana");
  const control = await tab(f, f.appId, elsewhere);
  f.expire(f.ana);
  f.shell.signOut(f.ana.session);
  assert.equal((await one.stream.next("ended")).data.reason, "signed_out");
  assert.equal((await two.stream.next("ended")).data.reason, "signed_out");
  assert.ok(await one.stream.waitClosed());
  assert.ok(await two.stream.waitClosed());
  // The control: the same person in another session keeps her stream, and a write still refreshes her view.
  assert.equal(control.stream.closed, false);
  await f.kernel.runApp(f.ana.user, f.appId, "toggle", [0, true], {});
  assert.equal((await control.stream.next("stale")).data.live, control.live);
  assert.deepEqual(
    control.stream.frames.filter((frame) => frame.event === "ended"),
    [],
  );
  control.stream.close();
});

test("a session that expires with no write ends its live views and closes its stream, and another session keeps its own", async (t) => {
  const f = await fixture(t);
  const one = await tab(f);
  const elsewhere = f.person("ana");
  const control = await tab(f, f.appId, elsewhere);
  f.expire(f.ana);
  assert.deepEqual((await one.stream.next("ended")).data, { live: one.live, reason: "session_ended" });
  assert.ok(await one.stream.waitClosed());
  assert.deepEqual(await control.stream.since("ended", 100), []);
  assert.equal(control.stream.closed, false);
  control.stream.close();
});

test("a session that reaches its deadline ends its stream at that moment, with no sweep", async (t) => {
  const f = await fixture(t, { live: { sweepMs: 60_000, recheckMs: 60_000 } });
  const deadline = Date.now() + 1_000;
  const brief = f.person("ana", 1_000);
  const one = await tab(f, f.appId, brief);
  const control = await tab(f);
  assert.deepEqual((await one.stream.next("ended", 3_000)).data, { live: one.live, reason: "session_ended" });
  assert.ok(Date.now() - deadline < 500, `ended ${Date.now() - deadline} ms after the deadline`);
  assert.ok(await one.stream.waitClosed());
  // The control: a session whose deadline is later keeps its stream.
  assert.deepEqual(await control.stream.since("ended", 100), []);
  assert.equal(control.stream.closed, false);
  control.stream.close();
});

test("an expired session gets no stale for a write that meets its live view", async (t) => {
  const f = await fixture(t, { live: { sweepMs: 60_000, recheckMs: 60_000 } });
  const one = await tab(f);
  f.expire(f.ana);
  await f.kernel.runApp(f.ana.user, f.appId, "toggle", [0, true], {});
  const ended = await one.stream.next("ended");
  assert.equal(ended.data.reason, "session_ended");
  assert.deepEqual(
    one.stream.frames.filter((frame) => frame.event === "stale"),
    [],
  );
});

test("a person holds the streams and live views of the limits, and a refused view still loads", async (t) => {
  const f = await fixture(t, { live: { limits: { streamsPerUser: 2, perUser: 2 } } });
  const apps = [f.appId, f.checklist("Dos"), f.checklist("Tres")];
  const first = await f.stream();
  const second = await f.stream();
  const refused = await f.stream();
  assert.equal(refused.status, 429);
  const other = await f.stream(f.ben);
  assert.equal(other.status, 200, "another person is not held by her limit");
  first.close();
  await sleep(50);
  const freed = await f.stream();
  assert.equal(freed.status, 200, "closing a stream frees its slot");
  freed.close();
  await sleep(50);
  const id = (await second.next("stream")).data.id as string;
  const opened = [];
  for (const app of apps.slice(0, 2)) opened.push(await f.open(app, id));
  assert.deepEqual(
    opened.map((response) => response.status),
    [200, 200],
  );
  const over = await f.open(apps[2] as string, id);
  assert.equal(over.status, 429);
  assert.deepEqual(await over.json(), { code: "live_limit", error: "Hay demasiadas vistas abiertas." });
  assert.equal((await f.view(apps[2] as string)).status, 200, "the view still works without refresh");
  // The control: closing a live view frees its slot.
  const { live } = (await (opened[0] as Response).json()) as { live: string };
  assert.equal(
    (
      await f.request(`/shell/api/apps/${apps[0]}/live/${live}`, {
        method: "DELETE",
        headers: { ...f.ana.cookie, origin: f.origin },
      })
    ).status,
    204,
  );
  assert.equal((await f.open(apps[2] as string, id)).status, 200);
  second.close();
  other.close();
});

test("a person closes a live view, and another session cannot", async (t) => {
  const f = await fixture(t);
  const stream = await f.stream();
  const id = (await stream.next("stream")).data.id as string;
  const { live } = (await (await f.open(f.appId, id)).json()) as { live: string };
  const close = (who: typeof f.ana, headers: Record<string, string> = {}) =>
    f.request(`/shell/api/apps/${f.appId}/live/${live}`, {
      method: "DELETE",
      headers: { ...who.cookie, origin: f.origin, ...headers },
    });
  assert.equal((await close(f.ben)).status, 404);
  assert.equal((await close(f.ana, { origin: "https://evil.example" })).status, 403);
  assert.equal((await close(f.ana)).status, 204);
  assert.equal((await close(f.ana)).status, 404);
  await f.toggle(f.appId, 0, true);
  assert.deepEqual(await stream.since("stale", 200), []);
  stream.close();
});

test("a reconnect gets a new stream, and the live views of the old one are gone", async (t) => {
  const f = await fixture(t);
  const before = await tab(f);
  before.stream.close();
  await sleep(50);
  assert.equal((await f.open(f.appId, before.id)).status, 404, "the old stream means nothing");
  const after = await tab(f);
  assert.notEqual(after.id, before.id);
  await f.toggle(f.appId, 0, true);
  assert.equal((await after.stream.next("stale")).data.live, after.live);
  const ends = f.store.listAudit(f.org, { kind: "live_view.end" }) as { detail?: { reason?: string } }[];
  assert.equal(ends[0]?.detail?.reason, "disconnected");
  after.stream.close();
});

test("the kernel audits the start and the end of a live view with the reason, and no push", async (t) => {
  const f = await fixture(t);
  const one = await tab(f);
  await f.toggle(f.appId, 0, true);
  await one.stream.next("stale");
  const starts = f.store.listAudit(f.org, { kind: "live_view.start" });
  assert.equal(starts.length, 1);
  assert.deepEqual(starts[0]?.detail, { appId: f.appId });
  assert.equal(starts[0]?.actorId, f.ana.user.id);
  assert.equal(starts[0]?.subjectId, one.live);
  f.shell.signOut(f.ana.session);
  await one.stream.waitClosed();
  const ends = f.store.listAudit(f.org, { kind: "live_view.end" });
  assert.deepEqual(
    ends.map(({ detail }) => detail),
    [{ appId: f.appId, reason: "signed_out" }],
  );
  // Neither the stream id nor the session is in the log.
  const log = JSON.stringify(f.store.listAudit(f.org));
  assert.ok(!log.includes(one.id));
  assert.ok(!log.includes(f.ana.session));
});

test("the kernel closes its streams with no ended event when it stops, and the server then closes with no force", async (t) => {
  const f = await fixture(t);
  const one = await tab(f);
  f.shell.close();
  assert.ok(await one.stream.waitClosed());
  assert.deepEqual(
    one.stream.frames.filter((frame) => frame.event === "ended"),
    [],
  );
  // A browser that reconnects on a kept-alive connection while the kernel stops gets no stream that nothing would end.
  assert.equal((await f.stream()).status, 503);
  const closed = await Promise.race([
    new Promise<boolean>((resolve) => f.server.close(() => resolve(true))),
    sleep(2_000).then(() => false),
  ]);
  assert.equal(closed, true, "the server waited for a connection that nothing ends");
});
