import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type { AppId, Identity, JsonValue, OrgId, UserId } from "@ag-os/protocol";
import { type ChangeSet, ChangeSetBuilder } from "./change-sets.ts";
import {
  type ChangeSequences,
  type LiveBinding,
  type LiveEvent,
  LiveHub,
  type LiveHubOptions,
  type LiveSink,
} from "./live-hub.ts";
import type { AccessDecision } from "./store.ts";

const ORG = "org" as OrgId;
const APP = "app-1" as AppId;
const allowed: AccessDecision = { status: "allowed", level: "owner" };
const denied = (code: string): AccessDecision => ({ status: "denied", code, message: "No." });

const person = (name: string): Identity => ({
  id: name as UserId,
  orgId: ORG,
  email: `${name}@example.test`,
  role: "member",
});

function binding(session = "session-a"): LiveBinding {
  return { session, surface: "shell", origin: "https://kernel.example" };
}

/** A set that a render of the App read: one `kv` key of one resource. */
function readsOf(app: AppId = APP, resource = "r1", key = "k1"): ChangeSet {
  const builder = new ChangeSetBuilder(ORG, app);
  builder.add({ kind: "kv-key", resourceId: resource, hash: key });
  return builder.seal();
}

/** A set that a write of the App changed. */
function writeOf(entry: Parameters<ChangeSetBuilder["add"]>[0], app: AppId = APP): ChangeSet {
  const builder = new ChangeSetBuilder(ORG, app);
  builder.add(entry);
  return builder.seal();
}

function setup(options: Partial<LiveHubOptions> = {}) {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const audits: { kind: string; subject: string; detail: JsonValue; actor: string }[] = [];
  const sequences: { app: number; resources: Map<string, number> } = { app: 0, resources: new Map([["r1", 0]]) };
  const hub = new LiveHub({
    audit: (_org, kind, subject, detail, actor) => audits.push({ kind, subject, detail, actor }),
    sequences: (): ChangeSequences => ({ app: sequences.app, resources: new Map(sequences.resources) }),
    ...options,
  });
  /** A browser tab: its stream, its events, and whether the kernel closed it. */
  function tab(user = person("ana"), session = "session-a", sessionExpires?: number) {
    const events: LiveEvent[] = [];
    const sink = { active: true, closed: false };
    const handlers: LiveSink = {
      send: (event) => events.push(event),
      close: () => {
        sink.closed = true;
      },
      sessionActive: () => sink.active,
      ...(sessionExpires === undefined ? {} : { sessionExpires }),
    };
    const opened = hub.openStream(user, binding(session), handlers);
    assert.notEqual(opened, "limit");
    const stream = (opened as { id: string }).id;
    let decision: AccessDecision = allowed;
    return {
      user,
      stream,
      events,
      sink,
      session,
      decide: (next: AccessDecision) => {
        decision = next;
      },
      open(app: AppId = APP) {
        const view = hub.openView(stream, user, binding(session), app, () => decision);
        assert.ok(typeof view === "object");
        return view.id;
      },
      /** Opens a live view and renders it once, so that its read set is the one of the render. */
      render(id: string, reads: ChangeSet = readsOf(), app: AppId = APP) {
        const render = hub.beginRender(id, binding(session), ORG, app);
        assert.ok(render);
        render.finish(reads);
      },
      stale: () => events.filter(({ type }) => type === "stale"),
      ended: () => events.filter(({ type }) => type === "ended"),
    };
  }
  return { hub, audits, sequences, tab };
}

test.afterEach(() => {
  mock.timers.reset();
});

test("a write that meets the read set of the last render pushes stale after 100 ms, and one that does not pushes nothing", () => {
  const { hub, tab } = setup();
  const ana = tab();
  const live = ana.open();
  ana.render(live, readsOf(APP, "r1", "k1"));

  // A write to another key of the same resource, and a write of another App to another resource, do not meet it.
  hub.written(writeOf({ kind: "kv-key", resourceId: "r1", hash: "other" }));
  hub.written(writeOf({ kind: "kv-key", resourceId: "r2", hash: "k1" }, "app-2" as AppId));
  mock.timers.tick(500);
  assert.deepEqual(ana.stale(), []);

  // The control: the same live view, still allowed, gets `stale` for the key that it read.
  hub.written(writeOf({ kind: "kv-key", resourceId: "r1", hash: "k1" }));
  mock.timers.tick(99);
  assert.deepEqual(ana.stale(), []);
  mock.timers.tick(1);
  assert.deepEqual(ana.stale(), [{ type: "stale", live }]);
});

test("a push carries the live view id and nothing else", () => {
  const { hub, tab } = setup();
  const ana = tab();
  const live = ana.open();
  ana.render(live);
  hub.written(writeOf({ kind: "app" }));
  mock.timers.tick(100);
  assert.equal(ana.stale().length, 1);
  assert.deepEqual(Object.keys(ana.stale()[0] ?? {}).sort(), ["live", "type"]);
  assert.equal(JSON.stringify(ana.stale()[0]), JSON.stringify({ type: "stale", live }));
});

test("writes inside the window coalesce into one push, and the window runs from the first write", () => {
  const { hub, tab } = setup();
  const ana = tab();
  const live = ana.open();
  ana.render(live);
  hub.written(writeOf({ kind: "kv-key", resourceId: "r1", hash: "k1" }));
  mock.timers.tick(60);
  hub.written(writeOf({ kind: "kv-key", resourceId: "r1", hash: "k1" }));
  mock.timers.tick(30);
  hub.written(writeOf({ kind: "kv-key", resourceId: "r1", hash: "k1" }));
  assert.equal(ana.stale().length, 0);
  mock.timers.tick(10);
  assert.equal(ana.stale().length, 1);
  mock.timers.tick(1_000);
  assert.equal(ana.stale().length, 1);
  // A later write starts a new window.
  hub.written(writeOf({ kind: "kv-key", resourceId: "r1", hash: "k1" }));
  mock.timers.tick(100);
  assert.equal(ana.stale().length, 2);
});

test("a live view that never rendered reads the whole App", () => {
  const { hub, tab } = setup();
  const ana = tab();
  const live = ana.open();
  hub.written(writeOf({ kind: "kv-key", resourceId: "r9", hash: "any" }));
  mock.timers.tick(100);
  assert.deepEqual(ana.stale(), [{ type: "stale", live }]);
});

test("the decision runs again before each push, and a denied person gets an end instead of stale", () => {
  const { hub, tab, audits } = setup();
  const ana = tab();
  const live = ana.open();
  ana.render(live);
  ana.decide(denied("unavailable"));
  hub.written(writeOf({ kind: "app" }));
  mock.timers.tick(100);
  assert.deepEqual(ana.stale(), []);
  assert.deepEqual(ana.ended(), [{ type: "ended", live, reason: "access_lost" }]);
  assert.equal(audits.at(-1)?.kind, "live_view.end");
  assert.deepEqual(audits.at(-1)?.detail, { appId: APP, reason: "access_lost" });
  // The ended live view takes no more writes.
  hub.written(writeOf({ kind: "app" }));
  mock.timers.tick(1_000);
  assert.equal(ana.events.length, 1);
});

test("a denied push has a control: the same person, still allowed, gets stale", () => {
  const { hub, tab } = setup();
  const denies = tab(person("ana"), "session-a");
  const allows = tab(person("ben"), "session-b");
  const first = denies.open();
  const second = allows.open();
  denies.render(first);
  allows.render(second);
  denies.decide(denied("published"));
  hub.written(writeOf({ kind: "app" }));
  mock.timers.tick(100);
  assert.deepEqual(denies.ended(), [{ type: "ended", live: first, reason: "published" }]);
  assert.deepEqual(allows.stale(), [{ type: "stale", live: second }]);
  assert.deepEqual(allows.ended(), []);
});

test("an expired session ends the stream before a push, and the person who is still signed in gets stale", () => {
  const { hub, tab } = setup();
  const expired = tab(person("ana"), "session-a");
  const active = tab(person("ben"), "session-b");
  const first = expired.open();
  const second = active.open();
  expired.render(first);
  active.render(second);
  expired.sink.active = false;
  hub.written(writeOf({ kind: "app" }));
  mock.timers.tick(100);
  assert.deepEqual(expired.stale(), []);
  assert.deepEqual(expired.ended(), [{ type: "ended", live: first, reason: "session_ended" }]);
  assert.equal(expired.sink.closed, true);
  assert.deepEqual(active.stale(), [{ type: "stale", live: second }]);
  assert.equal(active.sink.closed, false);
});

test("a session that expires with no write ends its live views at the next sweep", () => {
  const { tab, hub } = setup();
  const ana = tab();
  const live = ana.open();
  ana.render(live);
  ana.sink.active = false;
  mock.timers.tick(4_999);
  assert.deepEqual(ana.ended(), []);
  mock.timers.tick(1);
  assert.deepEqual(ana.ended(), [{ type: "ended", live, reason: "session_ended" }]);
  assert.equal(ana.sink.closed, true);
  assert.equal(hub.end({ session: "session-a" }, "signed_out"), 0);
});

test("a session ends its live views at its deadline, with no write and no sweep", () => {
  const { tab } = setup({ sweepMs: 600_000, recheckMs: 600_000 });
  const ana = tab(person("ana"), "session-a", 30_000);
  const later = tab(person("ben"), "session-b", 90_000);
  const live = ana.open();
  later.open();
  // The session store says the session ended once its deadline passes.
  ana.sink.active = false;
  mock.timers.tick(29_999);
  assert.deepEqual(ana.ended(), []);
  mock.timers.tick(1);
  assert.deepEqual(ana.ended(), [{ type: "ended", live, reason: "session_ended" }]);
  assert.equal(ana.sink.closed, true);
  // The control: a session whose deadline has not come keeps its stream.
  assert.deepEqual(later.ended(), []);
  assert.equal(later.sink.closed, false);
});

test("a logout ends every live view of that session at once, and no other", () => {
  const { hub, tab, audits } = setup();
  const one = tab(person("ana"), "session-a");
  const another = tab(person("ana"), "session-b");
  const first = one.open();
  const second = one.open("app-2" as AppId);
  const control = another.open();
  assert.equal(hub.end({ session: "session-a" }, "signed_out"), 2);
  assert.deepEqual(
    one.ended().map((event) => (event as { live: string }).live),
    [first, second],
  );
  assert.equal(one.sink.closed, true);
  assert.deepEqual(another.ended(), []);
  assert.equal(another.sink.closed, false);
  assert.ok(hub.beginRender(control, binding("session-b"), ORG, APP));
  assert.deepEqual(
    audits.filter(({ kind }) => kind === "live_view.end").map(({ detail }) => detail),
    [
      { appId: APP, reason: "signed_out" },
      { appId: "app-2", reason: "signed_out" },
    ],
  );
});

test("the end function ends the live views of an App, or only those of one user", () => {
  const { hub, tab } = setup();
  const ana = tab(person("ana"), "session-a");
  const ben = tab(person("ben"), "session-b");
  const otherApp = tab(person("cy"), "session-c");
  const a = ana.open();
  const b = ben.open();
  const c = otherApp.open("app-2" as AppId);
  assert.equal(hub.end({ org: ORG, app: APP, user: "ana" as UserId }, "access_lost"), 1);
  assert.deepEqual(ana.ended(), [{ type: "ended", live: a, reason: "access_lost" }]);
  assert.deepEqual(ben.ended(), []);
  assert.equal(ana.sink.closed, false, "the stream stays open for the person's other Apps");
  assert.equal(hub.end({ org: ORG, app: APP }, "published"), 1);
  assert.deepEqual(ben.ended(), [{ type: "ended", live: b, reason: "published" }]);
  assert.deepEqual(otherApp.ended(), []);
  assert.ok(hub.beginRender(c, binding("session-c"), ORG, "app-2" as AppId));
  assert.equal(hub.end({ org: "other-org" as OrgId, app: "app-2" as AppId }, "published"), 0);
});

test("ending an App closes its gateway streams, including one with no view, and another session stays open", () => {
  const { hub } = setup({ limits: { streamsPerUser: 3 } });
  const ana = person("ana");
  const open = (session: string, app: AppId, withView: boolean) => {
    const events: LiveEvent[] = [];
    const sink = { closed: false };
    const bound = { session, surface: "gateway" as const, origin: "https://notes.apps.example", app };
    const stream = hub.openStream(ana, bound, {
      send: (event) => events.push(event),
      close: () => {
        sink.closed = true;
      },
      sessionActive: () => true,
    });
    assert.equal(typeof stream, "object");
    const id = (stream as { id: string }).id;
    let live: string | undefined;
    if (withView) {
      const view = hub.openView(id, ana, bound, app, () => allowed);
      assert.equal(typeof view, "object");
      live = (view as { id: string }).id;
    }
    return { events, sink, live };
  };
  const notes = open("session-a", APP, true);
  const empty = open("session-b", APP, false);
  const kept = open("session-c", "app-2" as AppId, true);
  const spare = { send() {}, close() {}, sessionActive: () => true };
  const bound = { session: "more", surface: "gateway" as const, origin: "https://notes.apps.example", app: APP };
  assert.equal(hub.openStream(ana, bound, spare), "limit");
  assert.equal(hub.end({ org: ORG, app: APP }, "unpublished"), 1);
  assert.equal(notes.sink.closed, true);
  assert.deepEqual(notes.events, [{ type: "ended", live: notes.live, reason: "unpublished" }]);
  assert.equal(empty.sink.closed, true);
  assert.deepEqual(empty.events, []);
  assert.equal(kept.sink.closed, false);
  assert.deepEqual(kept.events, []);
  assert.equal(typeof hub.openStream(ana, { ...bound, session: "freed" }, spare), "object");
  assert.equal(typeof hub.openStream(ana, { ...bound, session: "freed-too" }, spare), "object");
  assert.equal(hub.openStream(ana, { ...bound, session: "over" }, spare), "limit");
});

test("a write tells a gateway stream nothing after access was lost, and the recheck closes it", () => {
  const { hub } = setup({ recheckMs: 1_000 });
  const open = (name: string) => {
    const user = person(name);
    const events: LiveEvent[] = [];
    const sink = { closed: false };
    let decision: AccessDecision = allowed;
    const bound = { session: name, surface: "gateway" as const, origin: "https://notes.apps.example", app: APP };
    const stream = hub.openStream(user, bound, {
      send: (event) => events.push(event),
      close: () => {
        sink.closed = true;
      },
      sessionActive: () => true,
    });
    assert.equal(typeof stream, "object");
    const view = hub.openView((stream as { id: string }).id, user, bound, APP, () => decision);
    assert.equal(typeof view, "object");
    return {
      events,
      sink,
      live: (view as { id: string }).id,
      decide: (next: AccessDecision) => {
        decision = next;
      },
    };
  };
  const lost = open("ana");
  const kept = open("ben");
  lost.decide(denied("not_owner"));
  hub.written(writeOf({ kind: "app" }));
  mock.timers.tick(100);
  assert.deepEqual(lost.events, [], "the write is not how the former owner learns they lost the App");
  assert.equal(lost.sink.closed, false);
  assert.deepEqual(kept.events, [{ type: "stale", live: kept.live }]);
  assert.equal(kept.sink.closed, false);
  mock.timers.tick(900);
  assert.deepEqual(lost.events, [{ type: "ended", live: lost.live, reason: "access_lost" }]);
  assert.equal(lost.sink.closed, true);
  assert.equal(kept.sink.closed, false);
});

test("a write tells a gateway stream nothing when its session ended out of band, and the sweep closes it", () => {
  const { hub } = setup({ sweepMs: 1_000, recheckMs: 60_000 });
  const open = (name: string) => {
    const user = person(name);
    const events: LiveEvent[] = [];
    const sink = { active: true, closed: false };
    const bound = { session: name, surface: "gateway" as const, origin: "https://notes.apps.example", app: APP };
    const stream = hub.openStream(user, bound, {
      send: (event) => events.push(event),
      close: () => {
        sink.closed = true;
      },
      sessionActive: () => sink.active,
    });
    assert.equal(typeof stream, "object");
    const view = hub.openView((stream as { id: string }).id, user, bound, APP, () => allowed);
    assert.equal(typeof view, "object");
    return { events, sink, live: (view as { id: string }).id };
  };
  const lost = open("ana");
  const kept = open("ben");
  lost.sink.active = false;
  hub.written(writeOf({ kind: "app" }));
  mock.timers.tick(100);
  assert.deepEqual(lost.events, [], "a write sends nothing when the session is already gone");
  assert.equal(lost.sink.closed, false);
  assert.deepEqual(kept.events, [{ type: "stale", live: kept.live }], "control: a valid session still gets stale");
  assert.equal(kept.sink.closed, false);
  mock.timers.tick(900);
  assert.deepEqual(lost.events, [{ type: "ended", live: lost.live, reason: "session_ended" }]);
  assert.equal(lost.sink.closed, true);
  assert.deepEqual(kept.events, [{ type: "stale", live: kept.live }]);
  assert.equal(kept.sink.closed, false);
});

test("a revoke ends the live view of that person", { todo: "waits for read-through sharing 04" }, () => {
  assert.fail("revoke is not on main");
});

test("the end of a share ends the live view of the recipient", { todo: "waits for read-through sharing 04" }, () => {
  assert.fail("share end is not on main");
});

test("a level change ends the live view of that person", { todo: "waits for read-through sharing 04" }, () => {
  assert.fail("level change is not on main");
});

test("a bump of a requirement version ends the live views of the App", {
  todo: "waits for read-through sharing 05",
}, () => {
  assert.fail("the growth helper of ticket 07 and the requirement bumps of read-through sharing are not on main");
});

test("a new Bundle for the App refreshes every live view of the App", { todo: "no API updates a Bundle today" }, () => {
  assert.fail("no API updates a Bundle");
});

test("the recheck every 60 seconds ends a live view whose access lapsed with no kernel event, and keeps the others", () => {
  const { tab } = setup();
  const lapsed = tab(person("ana"), "session-a");
  const kept = tab(person("ben"), "session-b");
  const first = lapsed.open();
  kept.open();
  lapsed.render(first);
  lapsed.decide(denied("unavailable"));
  mock.timers.tick(59_999);
  assert.deepEqual(lapsed.ended(), []);
  mock.timers.tick(1);
  assert.deepEqual(lapsed.ended(), [{ type: "ended", live: first, reason: "access_lost" }]);
  assert.deepEqual(kept.ended(), []);
  assert.equal(kept.sink.closed, false);
});

test("a first render that sees the write that came before it pushes nothing", () => {
  const { hub, tab, sequences } = setup();
  const ana = tab();
  const live = ana.open();
  // A process start writes to the whole App before the render is admitted.
  sequences.app++;
  hub.written(writeOf({ kind: "app" }));
  const render = hub.beginRender(live, binding(), ORG, APP);
  assert.ok(render);
  mock.timers.tick(50);
  render.finish(readsOf());
  mock.timers.tick(1_000);
  assert.deepEqual(ana.stale(), []);
});

test("a write that commits during a render pushes one stale as soon as the render ends", () => {
  const { hub, tab, sequences } = setup();
  const ana = tab();
  const live = ana.open();
  const render = hub.beginRender(live, binding(), ORG, APP);
  assert.ok(render);
  sequences.app++;
  hub.written(writeOf({ kind: "kv-key", resourceId: "r1", hash: "k1" }));
  mock.timers.tick(150);
  assert.deepEqual(ana.stale(), [], "no push while the render is in flight");
  render.finish(readsOf());
  assert.deepEqual(ana.stale(), [{ type: "stale", live }], "at once, with no window");
  mock.timers.tick(1_000);
  assert.equal(ana.stale().length, 1);
});

test("a write to a granted kv resource during a render moves its sequence and pushes stale", () => {
  const { hub, tab, sequences } = setup();
  const ana = tab();
  const live = ana.open();
  ana.render(live, readsOf(APP, "r1", "k1"));
  const render = hub.beginRender(live, binding(), ORG, APP);
  assert.ok(render);
  // Another App writes the shared resource. It does not move the sequence of this App.
  sequences.resources.set("r1", 1);
  render.finish(readsOf(APP, "r1", "k1"));
  assert.deepEqual(ana.stale(), [{ type: "stale", live }]);
});

test("a render with no write during it pushes nothing, whatever the sequences are", () => {
  const { hub, tab, sequences } = setup();
  const ana = tab();
  const live = ana.open();
  sequences.app = 7;
  sequences.resources.set("r1", 3);
  const render = hub.beginRender(live, binding(), ORG, APP);
  assert.ok(render);
  render.finish(readsOf());
  mock.timers.tick(1_000);
  assert.deepEqual(ana.stale(), []);
});

test("a failed render keeps the previous read set, and a write that met it still pushes", () => {
  const { hub, tab } = setup();
  const ana = tab();
  const live = ana.open();
  ana.render(live, readsOf(APP, "r1", "k1"));
  const render = hub.beginRender(live, binding(), ORG, APP);
  assert.ok(render);
  hub.written(writeOf({ kind: "kv-key", resourceId: "r1", hash: "k1" }));
  render.fail();
  mock.timers.tick(100);
  assert.equal(ana.stale().length, 1);
  // The previous read set still applies, and a write that did not meet it does nothing.
  hub.written(writeOf({ kind: "kv-key", resourceId: "r1", hash: "other" }));
  mock.timers.tick(1_000);
  assert.equal(ana.stale().length, 1);
  hub.written(writeOf({ kind: "kv-key", resourceId: "r1", hash: "k1" }));
  mock.timers.tick(100);
  assert.equal(ana.stale().length, 2);
});

test("a failed render of a live view with no read set uses the whole App", () => {
  const { hub, tab } = setup();
  const ana = tab();
  const live = ana.open();
  const render = hub.beginRender(live, binding(), ORG, APP);
  assert.ok(render);
  render.fail();
  hub.written(writeOf({ kind: "sqlite-table", hash: "t" }));
  mock.timers.tick(100);
  assert.deepEqual(ana.stale(), [{ type: "stale", live }]);
});

test("a live view that reads the whole App refreshes for a write of another App only to a resource it holds a grant to", () => {
  const { hub, tab } = setup();
  const ana = tab();
  const never = ana.open();
  const failed = tab(person("ben"), "session-b");
  const live = failed.open();
  const render = hub.beginRender(live, binding("session-b"), ORG, APP);
  assert.ok(render);
  render.fail();
  // Another App writes a resource that this App holds no grant to, in the same org.
  hub.written(writeOf({ kind: "kv-key", resourceId: "r9", hash: "k1" }, "app-2" as AppId));
  mock.timers.tick(1_000);
  assert.deepEqual(ana.stale(), []);
  assert.deepEqual(failed.stale(), []);
  // The control: the same App writes `r1`, which this App holds a grant to.
  hub.written(writeOf({ kind: "kv-key", resourceId: "r1", hash: "k1" }, "app-2" as AppId));
  mock.timers.tick(100);
  assert.deepEqual(ana.stale(), [{ type: "stale", live: never }]);
  assert.deepEqual(failed.stale(), [{ type: "stale", live }]);
});

test("a grant to a resource refreshes a whole-App live view for its writes, though the reload failed before it rendered", () => {
  const { hub, tab, sequences } = setup();
  const ana = tab();
  const live = ana.open();
  // The App gets a grant to `r2`, a write of the App. The reload it pushes fails before any render begins.
  sequences.resources.set("r2", 0);
  sequences.app++;
  hub.written(writeOf({ kind: "app" }));
  mock.timers.tick(100);
  assert.equal(ana.stale().length, 1);
  hub.written(writeOf({ kind: "kv-key", resourceId: "r2", hash: "k1" }, "app-2" as AppId));
  mock.timers.tick(100);
  assert.equal(ana.stale().length, 2, "a write to the new grant refreshes the view");
  // The control: a resource that the App holds no grant to still refreshes nothing.
  hub.written(writeOf({ kind: "kv-key", resourceId: "r9", hash: "k1" }, "app-2" as AppId));
  mock.timers.tick(1_000);
  assert.deepEqual(ana.stale(), [
    { type: "stale", live },
    { type: "stale", live },
  ]);
});

test("a revoke stops a whole-App live view from refreshing for that resource, though the reload failed before it rendered", () => {
  const { hub, tab, sequences } = setup();
  sequences.resources.set("r2", 0);
  const ana = tab();
  const live = ana.open();
  sequences.resources.delete("r1");
  sequences.app++;
  hub.written(writeOf({ kind: "app" }));
  mock.timers.tick(100);
  assert.equal(ana.stale().length, 1);
  hub.written(writeOf({ kind: "kv-key", resourceId: "r1", hash: "k1" }, "app-2" as AppId));
  mock.timers.tick(1_000);
  assert.equal(ana.stale().length, 1, "a write to the revoked resource refreshes nothing");
  // The control: a resource that the App still holds a grant to refreshes the view.
  hub.written(writeOf({ kind: "kv-key", resourceId: "r2", hash: "k1" }, "app-2" as AppId));
  mock.timers.tick(100);
  assert.deepEqual(ana.stale(), [
    { type: "stale", live },
    { type: "stale", live },
  ]);
});

test("a revoke stops a live view from refreshing for a resource its last render read, though the reload failed", () => {
  const OTHER = "app-2" as AppId;
  for (const revoked of [true, false]) {
    // The control keeps the grant, and the same writes refresh the view.
    mock.timers.reset();
    const { hub, tab, sequences } = setup();
    sequences.resources.set("r2", 0);
    const ana = tab();
    const live = ana.open();
    const reads = new ChangeSetBuilder(ORG, APP);
    reads.add({ kind: "kv-key", resourceId: "r1", hash: "k1" });
    reads.add({ kind: "kv-key", resourceId: "r2", hash: "k2" });
    ana.render(live, reads.seal());
    if (revoked) sequences.resources.delete("r1");
    sequences.app++;
    hub.written(writeOf({ kind: "app" }));
    mock.timers.tick(100);
    assert.equal(ana.stale().length, 1);
    // The reload fails, so the read set stays the one of the last render.
    const render = hub.beginRender(live, binding(), ORG, APP);
    assert.ok(render);
    render.fail();
    hub.written(writeOf({ kind: "kv-key", resourceId: "r1", hash: "k1" }, OTHER));
    mock.timers.tick(1_000);
    // A write that changes the read `r1` key and another key of `r2`, which the render did not read.
    const mixed = new ChangeSetBuilder(ORG, OTHER);
    mixed.add({ kind: "kv-key", resourceId: "r1", hash: "k1" });
    mixed.add({ kind: "kv-key", resourceId: "r2", hash: "other" });
    hub.written(mixed.seal());
    mock.timers.tick(1_000);
    assert.equal(
      ana.stale().length,
      revoked ? 1 : 3,
      revoked ? "a write to the revoked resource refreshes nothing" : "the control refreshes",
    );
    // A resource that the App still holds a grant to refreshes the view either way.
    hub.written(writeOf({ kind: "kv-key", resourceId: "r2", hash: "k2" }, OTHER));
    mock.timers.tick(100);
    assert.equal(ana.stale().length, revoked ? 2 : 4);
  }
});

test("a write to the whole App looks up its grants once for all its live views, though the lookup fails", () => {
  for (const fails of [true, false]) {
    mock.timers.reset();
    let calls = 0;
    let failing = false;
    const { hub, tab } = setup({
      sequences: () => {
        calls++;
        if (failing) throw new Error("store");
        return { app: 0, resources: new Map([["r1", 0]]) };
      },
    });
    const views = ["ana", "ben", "eva"].map((name) => {
      const user = tab(person(name), `session-${name}`);
      return { user, live: user.open() };
    });
    failing = fails;
    calls = 0;
    hub.written(writeOf({ kind: "app" }));
    assert.equal(calls, 1, fails ? "a failed lookup is not tried again for each view" : "one lookup");
    mock.timers.tick(100);
    for (const { user, live } of views) assert.deepEqual(user.stale(), [{ type: "stale", live }]);
  }
});

test("a render that ended after a newer one does not replace its read set", () => {
  const { hub, tab } = setup();
  const ana = tab();
  const live = ana.open();
  const older = hub.beginRender(live, binding(), ORG, APP);
  const newer = hub.beginRender(live, binding(), ORG, APP);
  assert.ok(older && newer);
  newer.finish(readsOf(APP, "r1", "newer"));
  // A write between the two ends meets the newer read set. The older render holds it, and its end schedules it.
  hub.written(writeOf({ kind: "kv-key", resourceId: "r1", hash: "newer" }));
  older.finish(readsOf(APP, "r1", "older"));
  mock.timers.tick(99);
  assert.deepEqual(ana.stale(), []);
  mock.timers.tick(1);
  assert.equal(ana.stale().length, 1);
  hub.written(writeOf({ kind: "kv-key", resourceId: "r1", hash: "older" }));
  mock.timers.tick(1_000);
  assert.equal(ana.stale().length, 1);
  hub.written(writeOf({ kind: "kv-key", resourceId: "r1", hash: "newer" }));
  mock.timers.tick(100);
  assert.equal(ana.stale().length, 2);
});

test("a render finishes once", () => {
  const { hub, tab } = setup();
  const ana = tab();
  const live = ana.open();
  const render = hub.beginRender(live, binding(), ORG, APP);
  assert.ok(render);
  render.finish(readsOf(APP, "r1", "first"));
  render.finish(readsOf(APP, "r1", "second"));
  render.fail();
  hub.written(writeOf({ kind: "kv-key", resourceId: "r1", hash: "second" }));
  mock.timers.tick(1_000);
  assert.deepEqual(ana.stale(), []);
});

test("a live view id from another session, App, or kernel opens no render, and the control opens one", () => {
  const { hub, tab } = setup();
  const ana = tab(person("ana"), "session-a");
  const live = ana.open();
  assert.equal(hub.beginRender(live, binding("session-b"), ORG, APP), undefined);
  assert.equal(hub.beginRender(live, binding("session-a"), ORG, "app-2" as AppId), undefined);
  assert.equal(hub.beginRender(live, { ...binding(), origin: "https://other.example" }, ORG, APP), undefined);
  assert.equal(hub.beginRender("unknown", binding(), ORG, APP), undefined);
  assert.ok(hub.beginRender(live, binding("session-a"), ORG, APP));
});

test("a stream id from another session or an unknown one answers the same, and the opener opens a live view", () => {
  const { hub, tab } = setup();
  const ana = tab(person("ana"), "session-a");
  const decide = () => allowed;
  const foreign = hub.openView(ana.stream, person("ana"), binding("session-b"), APP, decide);
  const unknown = hub.openView("nope", person("ana"), binding("session-a"), APP, decide);
  const otherUser = hub.openView(ana.stream, person("ben"), binding("session-a"), APP, decide);
  const otherSurface = hub.openView(
    ana.stream,
    person("ana"),
    { ...binding("session-a"), surface: "gateway" },
    APP,
    decide,
  );
  assert.deepEqual([foreign, unknown, otherUser, otherSurface], ["not_found", "not_found", "not_found", "not_found"]);
  assert.ok(typeof hub.openView(ana.stream, person("ana"), binding("session-a"), APP, decide) === "object");
});

test("a person holds 4 streams, and a fifth is refused until one closes", () => {
  const { hub, tab } = setup();
  const sink = { send() {}, close() {}, sessionActive: () => true };
  const streams = Array.from({ length: 4 }, () => tab(person("ana"), "session-a"));
  assert.equal(hub.openStream(person("ana"), binding(), sink), "limit");
  // The control: another person opens one, and so does the same person once a stream closes.
  tab(person("ben"), "session-b");
  hub.closeStream(streams[0]?.stream as string);
  assert.notEqual(hub.openStream(person("ana"), binding(), sink), "limit");
});

test("a person holds 10 live views, an App 100, and the kernel 2,000", () => {
  const { hub, tab, audits } = setup();
  const decide = () => allowed;
  const open = (entry: ReturnType<typeof tab>, app: string) =>
    hub.openView(entry.stream, entry.user, binding(entry.session), app as AppId, decide);

  // 10 live views for one person, each in its own App, and an 11th refused.
  const ana = tab(person("ana"), "session-a");
  for (let index = 0; index < 10; index++) assert.ok(typeof open(ana, `many-${index}`) === "object");
  assert.equal(open(ana, "many-10"), "limit");
  // The control: opening the same App again on the same stream replaces its live view and is no new one.
  assert.ok(typeof open(ana, "many-0") === "object");
  const replaced = audits.filter(
    ({ kind, detail }) => kind === "live_view.end" && (detail as { reason: string }).reason === "replaced",
  );
  assert.equal(replaced.length, 1);

  // 100 per App, from 100 people. The 101st is refused, and another App still takes one.
  for (let index = 0; index < 100; index++) {
    const entry = tab(person(`person-${index}`), `session-${index}`);
    assert.ok(typeof open(entry, "shared") === "object", `person ${index}`);
  }
  const extra = tab(person("extra"), "session-extra");
  assert.equal(open(extra, "shared"), "limit");
  assert.ok(typeof open(extra, "alone") === "object");

  // 2,000 per kernel, spread over Apps of at most 100 each. The next one is refused, and the control is one that frees a slot.
  let total = hub.stats().views;
  const bulk: ReturnType<typeof tab>[] = [];
  for (let app = 0; total < 2_000; app++) {
    for (let index = 0; index < 100 && total < 2_000; index++) {
      const entry = tab(person(`bulk-${app}-${index}`), `bulk-${app}-${index}`);
      assert.ok(typeof open(entry, `bulk-app-${app}`) === "object");
      bulk.push(entry);
      total++;
    }
  }
  assert.equal(hub.stats().views, 2_000);
  const over = tab(person("over"), "session-over");
  assert.equal(open(over, "bulk-app-fresh"), "limit");
  hub.closeStream(bulk[0]?.stream as string);
  assert.ok(typeof open(over, "bulk-app-fresh") === "object");
});

test("a stream that closes ends its live views, and a reconnect opens a new stream and its live views again", () => {
  const { hub, tab, audits } = setup();
  const ana = tab();
  const first = ana.open();
  hub.closeStream(ana.stream);
  assert.deepEqual(ana.events, [], "a closed connection gets no event");
  assert.equal(hub.beginRender(first, binding(), ORG, APP), undefined);
  assert.deepEqual(audits.at(-1)?.detail, { appId: APP, reason: "disconnected" });
  // The browser gets a new stream and opens its live views again on it. The old id means nothing there.
  const again = tab();
  assert.notEqual(again.stream, ana.stream);
  assert.equal(
    hub.openView(ana.stream, ana.user, binding(), APP, () => allowed),
    "not_found",
  );
  const second = again.open();
  assert.notEqual(second, first);
  hub.written(writeOf({ kind: "app" }));
  mock.timers.tick(100);
  assert.deepEqual(again.stale(), [{ type: "stale", live: second }]);
  assert.deepEqual(ana.events, []);
});

test("the kernel audits the start and the end of a live view, and no push", () => {
  const { hub, tab, audits } = setup();
  const ana = tab();
  const live = ana.open();
  ana.render(live);
  hub.written(writeOf({ kind: "app" }));
  mock.timers.tick(100);
  assert.equal(ana.stale().length, 1);
  assert.deepEqual(
    audits.map(({ kind }) => kind),
    ["live_view.start"],
  );
  assert.deepEqual(audits[0], { kind: "live_view.start", subject: live, detail: { appId: APP }, actor: "ana" });
  hub.closeView(live, binding());
  assert.deepEqual(audits.at(-1), {
    kind: "live_view.end",
    subject: live,
    detail: { appId: APP, reason: "closed" },
    actor: "ana",
  });
});

test("a live view that the person closes is gone, and another session cannot close it", () => {
  const { hub, tab } = setup();
  const ana = tab(person("ana"), "session-a");
  const live = ana.open();
  assert.equal(hub.closeView(live, binding("session-b")), false);
  assert.ok(hub.beginRender(live, binding("session-a"), ORG, APP));
  assert.equal(hub.closeView(live, binding("session-a")), true);
  assert.equal(hub.beginRender(live, binding("session-a"), ORG, APP), undefined);
  assert.equal(hub.closeView(live, binding("session-a")), false);
});

test("a start that the audit cannot record opens no live view", () => {
  const { hub, tab } = setup({
    audit: () => {
      throw new Error("audit unavailable");
    },
  });
  const ana = tab();
  assert.throws(() => hub.openView(ana.stream, ana.user, binding(), APP, () => allowed), /audit unavailable/);
  assert.equal(hub.stats().views, 0);
});

test("a stream whose sink throws is closed and ends its live views", () => {
  const { hub, audits } = setup();
  const user = person("ana");
  const opened = hub.openStream(user, binding(), {
    send() {
      throw new Error("socket closed");
    },
    close() {},
    sessionActive: () => true,
  });
  assert.notEqual(opened, "limit");
  const stream = (opened as { id: string }).id;
  const view = hub.openView(stream, user, binding(), APP, () => allowed);
  assert.ok(typeof view === "object");
  hub.written(writeOf({ kind: "app" }));
  mock.timers.tick(100);
  assert.equal(hub.beginRender(view.id, binding(), ORG, APP), undefined);
  assert.deepEqual(audits.at(-1)?.detail, { appId: APP, reason: "disconnected" });
});

test("closing the hub closes every stream with no event, refuses new ones, and stops its timers", () => {
  const { hub, tab } = setup();
  const ana = tab();
  const live = ana.open();
  hub.close();
  assert.deepEqual(ana.events, [], "a stop is no loss of access, so the browser reconnects instead");
  assert.equal(ana.sink.closed, true);
  assert.deepEqual(hub.stats(), { streams: 0, views: 0 });
  assert.equal(hub.beginRender(live, binding(), ORG, APP), undefined);
  assert.equal(
    hub.openStream(person("ana"), binding(), { send() {}, close() {}, sessionActive: () => true }),
    "closed",
  );
  mock.timers.tick(120_000);
  assert.deepEqual(ana.events, []);
});
