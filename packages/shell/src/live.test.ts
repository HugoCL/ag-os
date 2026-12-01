import assert from "node:assert/strict";
import { test } from "node:test";
import { createLiveViews, lingerMs, retryMs, serverEvents } from "./live.ts";

const encoder = new TextEncoder();
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A kernel of fakes: each `GET /shell/api/live` is one stream the test writes to, and each open answers `opens`. */
function fixture() {
  const requests: string[] = [];
  const streams: { send: (text: string) => void; end: () => void }[] = [];
  const timers: { run: () => void; ms: number }[] = [];
  const opens: (() => Response | Promise<Response>)[] = [];
  let streamStatus = 200;
  let next = 0;
  const views = createLiveViews({
    fetch: async (input, init) => {
      const method = init?.method ?? "GET";
      requests.push(`${method} ${input}`);
      if (input === "/shell/api/live") {
        if (streamStatus !== 200) return new Response(null, { status: streamStatus });
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        const body = new ReadableStream<Uint8Array>({
          start: (c) => {
            controller = c;
          },
        });
        init?.signal?.addEventListener("abort", () => controller.error(new Error("abort")));
        streams.push({ send: (text) => controller.enqueue(encoder.encode(text)), end: () => controller.close() });
        return new Response(body, { status: 200 });
      }
      if (method === "POST") return opens.shift()?.() ?? Response.json({ live: `live-${++next}` });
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
  const watch = (appId: string) =>
    views.watch(appId, { reload: () => events.push(`reload ${appId}`), lost: () => events.push(`lost ${appId}`) });
  const stream = (id: string) => streams.at(-1)?.send(`event: stream\ndata: {"id":"${id}"}\n\n`);
  const push = (type: string, live: string) => streams.at(-1)?.send(`event: ${type}\ndata: {"live":"${live}"}\n\n`);
  return {
    requests,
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
    fire: () => timers.shift()?.run(),
  };
}

test("the first stream event opens every App of the tab and reloads each one with its live view", async () => {
  const f = fixture();
  const a = f.watch("a");
  const b = f.watch("b");
  await tick();
  assert.deepEqual(f.requests, ["GET /shell/api/live"]);
  assert.equal(a.live(), null);
  f.stream("s1");
  await tick();
  await tick();
  assert.deepEqual(f.requests.slice(1), ["POST /shell/api/apps/a/live", "POST /shell/api/apps/b/live"]);
  assert.deepEqual(f.events, ["reload a", "reload b"]);
  assert.equal(a.live(), "live-1");
  assert.equal(b.live(), "live-2");
});

test("stale reloads only its own view, and ended closes it for good", async () => {
  const f = fixture();
  f.watch("a");
  f.watch("b");
  await tick();
  f.stream("s1");
  await tick();
  await tick();
  f.events.length = 0;
  f.push("stale", "live-2");
  f.push("stale", "live-9");
  f.streams[0]?.send(": keepalive\n\n");
  await tick();
  assert.deepEqual(f.events, ["reload b"]);
  f.push("ended", "live-1");
  f.push("stale", "live-1");
  await tick();
  assert.deepEqual(f.events, ["reload b", "lost a"]);
});

test("an App opened on a stream that is already up opens its live view at once", async () => {
  const f = fixture();
  f.watch("a");
  await tick();
  f.stream("s1");
  await tick();
  await tick();
  const b = f.watch("b");
  await tick();
  await tick();
  assert.equal(b.live(), "live-2");
  assert.equal(f.requests.filter((request) => request === "GET /shell/api/live").length, 1);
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

test("a stream that answers 401 closes every App of the tab, since the session ended", async () => {
  const f = fixture();
  f.refuseStreams(401);
  f.watch("a");
  f.watch("b");
  await tick();
  await tick();
  assert.deepEqual(f.events, ["lost a", "lost b"]);
  assert.deepEqual(f.timers, []);
});

test("an open over the limit leaves the view without refresh; any other refusal reloads it through its route", async () => {
  const f = fixture();
  f.opens.push(() => Response.json({ code: "live_limit" }, { status: 429 }));
  f.opens.push(() => new Response(null, { status: 403 }));
  const a = f.watch("a");
  const b = f.watch("b");
  await tick();
  f.stream("s1");
  await tick();
  await tick();
  assert.equal(a.live(), null);
  assert.equal(b.live(), null);
  assert.deepEqual(f.events, ["reload b"]);
});

test("leaving an App closes its live view, and the stream closes a moment after the last App leaves", async () => {
  const f = fixture();
  const a = f.watch("a");
  await tick();
  f.stream("s1");
  await tick();
  await tick();
  a.stop();
  assert.equal(f.requests.at(-1), "DELETE /shell/api/apps/a/live/live-1");
  assert.equal(f.timers.at(-1)?.ms, lingerMs);
  f.fire();
  await tick();
  assert.equal(f.requests.filter((request) => request === "GET /shell/api/live").length, 1);
  f.watch("b");
  await tick();
  assert.equal(f.requests.filter((request) => request === "GET /shell/api/live").length, 2);
});

test("an App opened while the stream lingers reuses it", async () => {
  const f = fixture();
  f.watch("a").stop();
  await tick();
  f.stream("s1");
  await tick();
  const b = f.watch("b");
  await tick();
  await tick();
  assert.deepEqual(f.timers, []);
  assert.equal(b.live(), "live-1");
  assert.equal(f.requests.filter((request) => request === "GET /shell/api/live").length, 1);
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
  assert.equal(f.requests.at(-1), "DELETE /shell/api/apps/a/live/late");
  assert.deepEqual(f.events, []);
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
