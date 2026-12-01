import assert from "node:assert/strict";
import { test } from "node:test";

// The same cases as `packages/shell/src/live.test.ts`, on the port of its client that the App Gateway serves. An App
// origin serves one App, so a tab holds one view, and the stream also answers 403 and 404 when the person lost the App.
type Client = typeof import("../../shell/src/live.ts");
const { createLiveViews, lingerMs, lostAccess, openTimeoutMs, retryMs, serialLoads, serverEvents }: Client =
  await import(new URL("./gateway-live.js", import.meta.url).href);

const encoder = new TextEncoder();
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * A kernel of fakes: each `GET /.agos/live` is one stream the test writes to, and each open answers `opens`. `hub`
 * holds the live view of the App as the kernel does: an open replaces it, and a close removes only the id it names.
 * With `holdOpens`, each open waits in `held` until the test lets it reach the kernel. With `holdCloses`, a close
 * never answers.
 *
 * `kernel` holds the same live views by stream, as the kernel does: an open on a stream that is gone answers 404, and a
 * stream that ends drops its live views. With `lagDisconnects`, the kernel sees a stream end only at `noticeDisconnects`.
 * `loads` records the live id that each reload names.
 */
function fixture() {
  const requests: string[] = [];
  const hub = new Map<string, string>();
  const held: (() => void)[] = [];
  let holdOpens = false;
  let holdCloses = false;
  const kernel = new Map<string, Map<string, string>>();
  /** The id that `stream` gave each stream, by its place in `streams`. */
  const streamIds: (string | undefined)[] = [];
  let lag = false;
  const lagged: (() => void)[] = [];
  const loads: { app: string; live: string | null }[] = [];
  const streams: { send: (text: string) => void; end: () => void }[] = [];
  const timers: { run: () => void; ms: number }[] = [];
  const opens: (() => Response | Promise<Response>)[] = [];
  let streamStatus = 200;
  let next = 0;
  const views = createLiveViews({
    fetch: async (input, init) => {
      const method = init?.method ?? "GET";
      requests.push(`${method} ${input}`);
      if (input === "/.agos/live" && method === "GET") {
        if (streamStatus !== 200) return new Response(null, { status: streamStatus });
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        const body = new ReadableStream<Uint8Array>({
          start: (c) => {
            controller = c;
          },
        });
        const index = streams.length;
        const drop = () => {
          const id = streamIds[index];
          const run = () => id !== undefined && kernel.delete(id);
          if (lag) lagged.push(run);
          else run();
        };
        init?.signal?.addEventListener("abort", () => {
          controller.error(new Error("abort"));
          drop();
        });
        streams.push({
          send: (text) => controller.enqueue(encoder.encode(text)),
          end: () => {
            controller.close();
            drop();
          },
        });
        return new Response(body, { status: 200 });
      }
      // The origin serves one App, which the tests name `a`.
      const app = "a";
      const [, , , closing] = String(input).split("/");
      if (method === "POST") {
        const on = (JSON.parse(String(init?.body)) as { stream: string }).stream;
        const arrive = () => {
          const views = kernel.get(on);
          const answer =
            opens.shift()?.() ??
            (views ? Response.json({ live: `live-${++next}` }) : Response.json({ error: "No." }, { status: 404 }));
          if (answer instanceof Response && answer.ok)
            void answer
              .clone()
              .json()
              .then((body) => {
                const { live } = body as { live: string };
                hub.set(app, live);
                views?.set(app, live);
              });
          return answer;
        };
        const answer = holdOpens ? new Promise<Response>((resolve) => held.push(() => resolve(arrive()))) : arrive();
        // As a browser's fetch does, an open whose signal aborts fails.
        return new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
          Promise.resolve(answer).then(resolve, reject);
        });
      }
      if (holdCloses) return new Promise<Response>(() => {});
      if (hub.get(app) === closing) hub.delete(app);
      for (const views of kernel.values()) if (views.get(app) === closing) views.delete(app);
      return new Response(null, { status: 204 });
    },
    setTimeout: (run, ms) => {
      const timer = { run, ms };
      timers.push(timer);
      return timer;
    },
    clearTimeout: (handle) => {
      const index = timers.indexOf(handle as (typeof timers)[number]);
      if (index !== -1) timers.splice(index, 1);
    },
  });
  const events: string[] = [];
  const watch = (appId: string) => {
    const handle = views.watch(appId, {
      reload: () => {
        events.push(`reload ${appId}`);
        loads.push({ app: appId, live: handle.live() });
      },
      lost: () => events.push(`lost ${appId}`),
    });
    return handle;
  };
  const stream = (id: string) => {
    streamIds[streams.length - 1] = id;
    kernel.set(id, new Map());
    streams.at(-1)?.send(`event: stream\ndata: {"id":"${id}"}\n\n`);
  };
  const push = (type: string, live: string) => streams.at(-1)?.send(`event: ${type}\ndata: {"live":"${live}"}\n\n`);
  return {
    requests,
    hub,
    kernel,
    loads,
    lagDisconnects: () => {
      lag = true;
    },
    noticeDisconnects: () => {
      for (const run of lagged.splice(0)) run();
    },
    held,
    holdOpens: () => {
      holdOpens = true;
    },
    holdCloses: () => {
      holdCloses = true;
    },
    streams,
    timers,
    opens,
    events,
    watch,
    stream,
    push,
    refuseStreams: (status: number) => {
      streamStatus = status;
    },
    /** Runs the first timer, or the first one of `ms`. */
    fire: (ms?: number) => {
      const index = ms === undefined ? 0 : timers.findIndex((timer) => timer.ms === ms);
      assert.notEqual(index, -1, `no timer of ${ms} ms`);
      timers.splice(index, 1)[0]?.run();
    },
  };
}

test("the first stream event opens the view of the tab and reloads it with its live view", async () => {
  const f = fixture();
  const a = f.watch("a");
  await tick();
  assert.deepEqual(f.requests, ["GET /.agos/live"]);
  assert.equal(a.live(), null);
  f.stream("s1");
  await tick();
  await tick();
  assert.deepEqual(f.requests.slice(1), ["POST /.agos/live"]);
  assert.deepEqual(f.events, ["reload a"]);
  assert.equal(a.live(), "live-1");
});

test("stale reloads only its own view, and ended closes it for good", async () => {
  const f = fixture();
  f.watch("a");
  await tick();
  f.stream("s1");
  await tick();
  await tick();
  f.events.length = 0;
  f.push("stale", "live-1");
  f.push("stale", "live-9");
  f.streams[0]?.send(": keepalive\n\n");
  await tick();
  assert.deepEqual(f.events, ["reload a"]);
  f.push("ended", "live-1");
  f.push("stale", "live-1");
  await tick();
  assert.deepEqual(f.events, ["reload a", "lost a"]);
});

test("a view opened on a stream that is already up opens its live view at once", async () => {
  const f = fixture();
  f.watch("a").stop();
  await tick();
  f.stream("s1");
  await tick();
  await tick();
  const again = f.watch("a");
  await tick();
  await tick();
  assert.equal(again.live(), "live-1");
  assert.equal(f.requests.filter((request) => request === "GET /.agos/live").length, 1);
});

test("a reconnect opens every live view again on the new stream and reloads each view", async () => {
  const f = fixture();
  const a = f.watch("a");
  await tick();
  f.stream("s1");
  await tick();
  await tick();
  f.streams[0]?.end();
  await tick();
  assert.equal(a.live(), null);
  assert.equal(f.timers.at(-1)?.ms, retryMs.first);
  f.events.length = 0;
  f.fire();
  await tick();
  f.stream("s2");
  await tick();
  await tick();
  assert.deepEqual(f.events, ["reload a"]);
  assert.equal(a.live(), "live-2");
});

test("a stream over the limit waits longer before it tries again, and the views keep working", async () => {
  const f = fixture();
  f.refuseStreams(429);
  const a = f.watch("a");
  await tick();
  await tick();
  assert.equal(f.timers.at(-1)?.ms, retryMs.limit);
  assert.deepEqual(f.events, []);
  assert.equal(a.live(), null);
});

test("a stream that is refused again and again waits longer each time, up to a cap", async () => {
  const f = fixture();
  f.refuseStreams(503);
  f.watch("a");
  const delays: number[] = [];
  for (let attempt = 0; attempt < 7; attempt++) {
    await tick();
    await tick();
    delays.push(f.timers.at(-1)?.ms ?? 0);
    f.fire();
  }
  assert.deepEqual(delays, [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
});

for (const status of [401, 403, 404]) {
  test(`a stream that answers ${status} closes the view of the tab, since the person lost the App`, async () => {
    const f = fixture();
    f.refuseStreams(status);
    f.watch("a");
    await tick();
    await tick();
    assert.deepEqual(f.events, ["lost a"]);
    assert.deepEqual(f.timers, []);
  });
}

for (const [refusal, events] of [
  [() => Response.json({ code: "live_limit" }, { status: 429 }), []],
  [() => new Response(null, { status: 403 }), ["reload a"]],
] as const) {
  test(`an open over the limit leaves the view without refresh; any other refusal reloads it through its route: ${events.length ? "another" : "429"}`, async () => {
    const f = fixture();
    f.opens.push(refusal);
    const a = f.watch("a");
    await tick();
    f.stream("s1");
    await tick();
    await tick();
    assert.equal(a.live(), null);
    assert.deepEqual(f.events, events);
  });
}

test("leaving the view closes its live view, and the stream closes a moment after it leaves", async () => {
  const f = fixture();
  const a = f.watch("a");
  await tick();
  f.stream("s1");
  await tick();
  await tick();
  a.stop();
  assert.equal(f.requests.at(-1), "DELETE /.agos/live/live-1");
  assert.equal(f.timers.at(-1)?.ms, lingerMs);
  f.fire();
  await tick();
  assert.equal(f.requests.filter((request) => request === "GET /.agos/live").length, 1);
  f.watch("a");
  await tick();
  assert.equal(f.requests.filter((request) => request === "GET /.agos/live").length, 2);
});

test("a view opened while the stream lingers reuses it", async () => {
  const f = fixture();
  f.watch("a").stop();
  await tick();
  f.stream("s1");
  await tick();
  const again = f.watch("a");
  await tick();
  await tick();
  assert.deepEqual(f.timers, []);
  assert.equal(again.live(), "live-1");
  assert.equal(f.requests.filter((request) => request === "GET /.agos/live").length, 1);
});

test("a live view that opens after the person left is closed at once", async () => {
  const f = fixture();
  let answer!: (response: Response) => void;
  f.opens.push(() => new Promise((resolve) => (answer = resolve)));
  const a = f.watch("a");
  await tick();
  f.stream("s1");
  await tick();
  a.stop();
  answer(Response.json({ live: "late" }));
  await tick();
  await tick();
  assert.equal(f.requests.at(-1), "DELETE /.agos/live/late");
  assert.deepEqual(f.events, []);
});

for (const order of ["oldest", "newest"] as const) {
  test(`returning to an App while its first open is in flight keeps the live view the kernel holds, ${order} open first`, async () => {
    const f = fixture();
    f.holdOpens();
    const first = f.watch("a");
    await tick();
    f.stream("s1");
    await tick();
    // The person leaves while the open is in flight, and comes back while the stream lingers.
    first.stop();
    const again = f.watch("a");
    await tick();
    // The kernel takes the opens that reach it in this order, each one replacing the live view of the App.
    while (f.held.length) {
      const arrive = order === "oldest" ? f.held.shift() : f.held.pop();
      arrive?.();
      for (let step = 0; step < 6; step++) await tick();
    }
    assert.ok(again.live(), "the screen holds a live view");
    assert.equal(again.live(), f.hub.get("a"), "the one the kernel holds");
    f.events.length = 0;
    f.push("stale", again.live() as string);
    await tick();
    assert.deepEqual(f.events, ["reload a"]);
  });
}

test("an open stuck on a stream that ended does not hold the open on the next stream", async () => {
  const f = fixture();
  f.holdOpens();
  const a = f.watch("a");
  await tick();
  f.stream("s1");
  await tick();
  f.streams[0]?.end();
  await tick();
  f.fire(retryMs.first);
  await tick();
  f.stream("s2");
  await tick();
  await tick();
  assert.equal(f.requests.filter((request) => request === "POST /.agos/live").length, 2);
  // The new stream's open reaches the kernel while the old one is still stuck.
  f.held.pop()?.();
  for (let step = 0; step < 6; step++) await tick();
  assert.equal(a.live(), f.hub.get("a"));
  assert.ok(a.live());
});

for (const late of [false, true]) {
  test(`a close that never answers does not hold the next open of the App${late ? ", when it closes a late open" : ""}`, async () => {
    const f = fixture();
    let answer!: (response: Response) => void;
    if (late) f.opens.push(() => new Promise((resolve) => (answer = resolve)));
    const first = f.watch("a");
    await tick();
    f.stream("s1");
    await tick();
    await tick();
    f.holdCloses();
    first.stop();
    const again = f.watch("a");
    if (late) answer(Response.json({ live: "late" }));
    for (let step = 0; step < 6; step++) await tick();
    assert.ok(f.requests.includes(`DELETE /.agos/live/${late ? "late" : "live-1"}`));
    assert.ok(again.live(), "the App opened again");
    assert.equal(again.live(), f.hub.get("a"));
  });
}

for (const stuck of ["answer", "body"] as const) {
  test(`an open whose ${stuck} never arrives times out, and the view opens again on a new stream`, async () => {
    const f = fixture();
    f.opens.push(() =>
      stuck === "answer" ? new Promise<Response>(() => {}) : new Response(new ReadableStream(), { status: 200 }),
    );
    const a = f.watch("a");
    await tick();
    f.stream("s1");
    for (let step = 0; step < 4; step++) await tick();
    assert.equal(a.live(), null);
    // The open may still reach the kernel and replace a newer live view, so the stream and its live views go.
    f.fire(openTimeoutMs);
    for (let step = 0; step < 4; step++) await tick();
    f.fire(retryMs.first);
    await tick();
    assert.equal(f.requests.filter((request) => request === "GET /.agos/live").length, 2);
    f.events.length = 0;
    f.stream("s2");
    for (let step = 0; step < 4; step++) await tick();
    assert.equal(a.live(), "live-1");
    assert.equal(a.live(), f.hub.get("a"));
    assert.deepEqual(f.events, ["reload a"]);
  });
}

test("returning to an App whose first open never answers opens it on the next stream", async () => {
  const f = fixture();
  f.holdOpens();
  const first = f.watch("a");
  await tick();
  f.stream("s1");
  await tick();
  first.stop();
  // The open of the return waits behind the stuck one on the same stream.
  const again = f.watch("a");
  for (let step = 0; step < 4; step++) await tick();
  assert.equal(f.requests.filter((request) => request === "POST /.agos/live").length, 1);
  f.fire(openTimeoutMs);
  for (let step = 0; step < 4; step++) await tick();
  assert.equal(
    f.requests.filter((request) => request === "POST /.agos/live").length,
    1,
    "the dying stream gets no open",
  );
  f.fire(retryMs.first);
  await tick();
  f.stream("s2");
  for (let step = 0; step < 4; step++) await tick();
  f.held.pop()?.();
  for (let step = 0; step < 6; step++) await tick();
  assert.ok(again.live());
  assert.equal(again.live(), f.hub.get("a"));
});

for (const late of ["before the next stream", "while the next open is in flight", "after the next open"] as const) {
  for (const lagging of [false, true]) {
    test(`an open that times out and reaches the kernel ${late}${lagging ? ", before the kernel sees its stream end," : ""} leaves one live view of the App, on the current stream`, async () => {
      const f = fixture();
      f.holdOpens();
      if (lagging) f.lagDisconnects();
      const first = f.watch("a");
      await tick();
      f.stream("s1");
      await tick();
      first.stop();
      const again = f.watch("a");
      for (let step = 0; step < 4; step++) await tick();
      f.fire(openTimeoutMs);
      for (let step = 0; step < 4; step++) await tick();
      const settle = async () => {
        for (let step = 0; step < 6; step++) await tick();
      };
      // The open that timed out, on `s1`, and later the one of the next stream, on `s2`.
      const timedOut = f.held.shift();
      assert.ok(timedOut);
      if (late === "before the next stream") {
        timedOut();
        await settle();
      }
      f.fire(retryMs.first);
      await tick();
      f.stream("s2");
      for (let step = 0; step < 4; step++) await tick();
      assert.equal(f.held.length, 1, "the next stream opens the App once");
      if (late === "while the next open is in flight") {
        timedOut();
        await settle();
      }
      f.held.shift()?.();
      await settle();
      if (late === "after the next open") {
        timedOut();
        await settle();
      }
      if (lagging) assert.ok(f.kernel.get("s1")?.has("a"), "the late open reached the old stream in the kernel");
      f.noticeDisconnects();
      assert.ok(again.live(), "the screen holds a live view");
      assert.equal(again.live(), f.kernel.get("s2")?.get("a"), "the one the kernel holds on the current stream");
      assert.equal(f.kernel.has("s1"), false, "the kernel dropped the old stream and any live view it opened late");
      const kept = [...f.kernel.values()].filter((views) => views.has("a"));
      assert.equal(kept.length, 1, "one live view of the App in the kernel");
      assert.ok(f.loads.length > 0);
      for (const load of f.loads)
        assert.equal(load.live, again.live(), "every load names the live view of the current stream");
    });
  }
}

test("an open that answers in time leaves no timer behind", async () => {
  // The control of the test above.
  const f = fixture();
  const a = f.watch("a");
  await tick();
  f.stream("s1");
  for (let step = 0; step < 4; step++) await tick();
  assert.equal(a.live(), "live-1");
  assert.deepEqual(f.timers, []);
  assert.equal(f.requests.filter((request) => request === "GET /.agos/live").length, 1);
});

test("serverEvents reads events split across chunks and skips keepalives", async () => {
  const chunks = ["event: st", 'ale\ndata: {"live":"x"}\n', "\n: keepalive\n\n", 'data: {"a":1}\r\n\r\n'];
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  const events = [];
  for await (const event of serverEvents(body)) events.push(event);
  assert.deepEqual(events, [
    { type: "stale", data: '{"live":"x"}' },
    { type: "message", data: '{"a":1}' },
  ]);
});

test("a view whose first load after its access check is refused for good closes, and a passing failure does not", async () => {
  // `/access` let the person in, so a 401, a 404, or a bare 403 on the first load means the App was lost in between.
  for (const response of [
    new Response(null, { status: 401 }),
    new Response(null, { status: 404 }),
    new Response(null, { status: 403 }),
    Response.json({ error: "No." }, { status: 403 }),
  ]) {
    assert.equal(await lostAccess(response), true, `a first load answered ${response.status} closes the view`);
  }
  // The control: a refusal that names its code and a failure of the server leave the view to retry.
  for (const response of [
    Response.json({ code: "busy", error: "Ocupada." }, { status: 403 }),
    new Response(null, { status: 500 }),
    Response.json({ code: "busy", error: "Ocupada." }, { status: 503 }),
  ]) {
    assert.equal(await lostAccess(response), false, `a first load answered ${response.status} retries`);
  }
});

test("a load that fails still runs the one that a change queued during it, and a gone view runs none", async () => {
  const runs: string[] = [];
  let mounted = true;
  const pending: { resolve: (ok: boolean) => void; reject: (error: Error) => void }[] = [];
  const { now: load } = serialLoads(
    () => {
      runs.push("load");
      const { promise, resolve, reject } = Promise.withResolvers<boolean>();
      pending.push({ resolve, reject });
      return promise;
    },
    () => mounted,
  );
  void load();
  void load();
  void load();
  assert.equal(runs.length, 1, "one at a time");
  pending[0]?.reject(new Error("offline"));
  await tick();
  assert.equal(runs.length, 2, "the queued load runs after the failed one");
  pending[1]?.resolve(true);
  await tick();
  assert.equal(runs.length, 2, "two calls during one load queue one more, not two");
  // The control: once the view is gone, a queued load does not run.
  void load();
  void load();
  mounted = false;
  pending[2]?.reject(new Error("offline"));
  await tick();
  assert.equal(runs.length, 3);
});

/** `serialLoads` over loads that wait in `pending` until the test settles them, and timers the test fires. */
function loadsFixture() {
  const pending: ((ok: boolean) => void)[] = [];
  const timers: { run: () => void; ms: number }[] = [];
  let mounted = true;
  const loads = serialLoads(
    () => {
      const { promise, resolve } = Promise.withResolvers<boolean>();
      pending.push(resolve);
      return promise;
    },
    () => mounted,
    {
      setTimeout: (run, ms) => {
        const timer = { run, ms };
        timers.push(timer);
        return timer;
      },
      clearTimeout: (handle) => {
        const index = timers.indexOf(handle as (typeof timers)[number]);
        if (index !== -1) timers.splice(index, 1);
      },
    },
  );
  return {
    loads,
    pending,
    timers,
    /** Settles the last load and lets the queue go on. */
    settle: async (ok: boolean) => {
      pending.at(-1)?.(ok);
      await tick();
    },
    fire: async () => {
      timers.shift()?.run();
      await tick();
    },
    unmount: () => {
      mounted = false;
    },
  };
}

test("a stale after failed loads waits 1 s, then twice as long per failed load up to 60 s, and a load that works resets it", async () => {
  const f = loadsFixture();
  void f.loads.now();
  await f.settle(false);
  const waits: number[] = [];
  for (let failed = 1; failed <= 8; failed++) {
    f.loads.stale();
    assert.equal(f.pending.length, failed, "the stale waits instead of loading");
    waits.push(f.timers[0]?.ms ?? 0);
    await f.fire();
    assert.equal(f.pending.length, failed + 1, "the wait ends in one load");
    await f.settle(false);
  }
  assert.deepEqual(waits, [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]);
  // A load that works resets the wait, so the next stale reloads at once.
  f.loads.stale();
  await f.fire();
  await f.settle(true);
  f.loads.stale();
  assert.equal(f.timers.length, 0);
  assert.equal(f.pending.length, 11);
});

test("without a failed load, a stale reloads at once", async () => {
  // The control of the test above.
  const f = loadsFixture();
  void f.loads.now();
  await f.settle(true);
  f.loads.stale();
  assert.equal(f.timers.length, 0);
  assert.equal(f.pending.length, 2);
});

test("a stale during a load that fails waits, and a load the person starts never waits", async () => {
  const f = loadsFixture();
  void f.loads.now();
  f.loads.stale();
  await f.settle(false);
  assert.equal(f.pending.length, 1, "the stale queued during the failed load waits");
  assert.deepEqual(
    f.timers.map((timer) => timer.ms),
    [1_000],
  );
  f.loads.stale();
  f.loads.stale();
  assert.equal(f.timers.length, 1, "stales during a wait share it");
  // The person's load runs at once and covers the change, so the wait goes.
  void f.loads.now();
  assert.equal(f.pending.length, 2);
  assert.equal(f.timers.length, 0);
  // A load the person starts during a failing load still runs right after it, as before.
  void f.loads.now();
  await f.settle(false);
  assert.equal(f.pending.length, 3);
  assert.equal(f.timers.length, 0);
  // A wait that ends after the view is gone loads nothing.
  f.loads.stale();
  await f.settle(false);
  assert.equal(f.timers.length, 1);
  f.unmount();
  await f.fire();
  assert.equal(f.pending.length, 3);
});

test("a load the person starts during a wait, and that fails, keeps the change pending and waits again", async () => {
  const f = loadsFixture();
  void f.loads.now();
  await f.settle(false);
  f.loads.stale();
  assert.equal(f.timers[0]?.ms, 1_000);
  // The person's load runs at once instead of the wait, and fails too.
  void f.loads.now();
  assert.equal(f.timers.length, 0);
  await f.settle(false);
  assert.deepEqual(
    f.timers.map((timer) => timer.ms),
    [2_000],
    "the change that the wait was for still gets its load",
  );
  await f.fire();
  assert.equal(f.pending.length, 3);
  // A load that the wait ran and that fails waits again, with no new stale.
  await f.settle(false);
  assert.deepEqual(
    f.timers.map((timer) => timer.ms),
    [4_000],
  );
  await f.fire();
  await f.settle(true);
  assert.equal(f.pending.length, 4);
  assert.equal(f.timers.length, 0, "a load that works settles it");
});

test("a load the person starts during a wait, and that works, settles the change", async () => {
  // The control of the test above.
  const f = loadsFixture();
  void f.loads.now();
  await f.settle(false);
  f.loads.stale();
  void f.loads.now();
  await f.settle(true);
  assert.equal(f.timers.length, 0);
  assert.equal(f.pending.length, 2);
});
