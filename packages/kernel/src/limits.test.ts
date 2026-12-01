import assert from "node:assert/strict";
import { test } from "node:test";
import { AppGates, CallLimiter, GateBusy, type GateWait } from "./limits.ts";

test("enforces exact concurrency boundary and releases slots idempotently", () => {
  let now = 0;
  const limiter = new CallLimiter(16, 200, () => now);
  const held: Array<() => void> = [];
  for (let i = 0; i < 16; i++) {
    const slot = limiter.acquire();
    assert.equal(slot.ok, true);
    if (slot.ok) held.push(slot.release);
  }
  assert.equal(limiter.inFlight, 16);
  const extra = limiter.acquire();
  assert.deepEqual(extra, {
    ok: false,
    code: "too_many_concurrent_calls",
    message: "Demasiadas llamadas concurrentes.",
  });

  // Releasing one slot allows one more call; double-release does not underflow.
  held[0]?.();
  held[0]?.();
  assert.equal(limiter.inFlight, 15);
  const next = limiter.acquire();
  assert.equal(next.ok, true);
  if (next.ok) next.release();
  for (const release of held) release();
  assert.equal(limiter.inFlight, 0);
  now += 1000;
});

test("enforces exact rate limit boundary and refills tokens over time", () => {
  let now = 1000;
  const limiter = new CallLimiter(16, 200, () => now);
  for (let i = 0; i < 200; i++) {
    const slot = limiter.acquire();
    assert.equal(slot.ok, true);
    if (slot.ok) slot.release();
  }
  const limited = limiter.acquire();
  assert.deepEqual(limited, {
    ok: false,
    code: "rate_limited",
    message: "Límite de llamadas excedido.",
  });

  // 4 ms is 0.8 tokens (< 1), still refused; 5 ms is 1.0 token, allowed.
  now += 4;
  assert.equal(limiter.acquire().ok, false);
  now += 1;
  const one = limiter.acquire();
  assert.equal(one.ok, true);
  if (one.ok) one.release();
  assert.equal(limiter.acquire().ok, false);

  // A full second refills up to capacity (never above maxPerSecond).
  now += 5000;
  for (let i = 0; i < 200; i++) {
    const slot = limiter.acquire();
    assert.equal(slot.ok, true);
    if (slot.ok) slot.release();
  }
  assert.equal(limiter.acquire().ok, false);
});

test("concurrency refusal does not consume rate tokens", () => {
  const now = 0;
  const limiter = new CallLimiter(2, 3, () => now);
  const a = limiter.acquire();
  const b = limiter.acquire();
  assert.equal(a.ok && b.ok, true);
  for (let i = 0; i < 10; i++) {
    const refused = limiter.acquire();
    assert.equal(refused.ok, false);
    if (!refused.ok) assert.equal(refused.code, "too_many_concurrent_calls");
  }
  if (a.ok) a.release();
  const c = limiter.acquire();
  assert.equal(c.ok, true);
  if (b.ok) b.release();
  if (c.ok) c.release();
});

const APP = "org:app";
const wait =
  (actor: string, overrides: Partial<GateWait> = {}) =>
  (): GateWait => ({
    actor,
    queue: 32,
    perActor: 4,
    startMs: 30_000,
    ...overrides,
  });
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** Resolves to true once the promise has settled, without waiting for it. */
async function started(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  void promise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await tick();
  return settled;
}

test("readers of one App run together, and a gate of another App is separate", async () => {
  const gates = new AppGates();
  const readers = [gates.acquire(APP, "read", wait("ana")), gates.acquire(APP, "read", wait("luz"))];
  const [first, second] = await Promise.all(readers);
  assert.deepEqual(gates.state(APP), { running: 2, waiting: 0 });
  const other = await gates.acquire("org:other", "write", wait("ana"));
  assert.deepEqual(gates.state("org:other"), { running: 1, waiting: 0 });
  first?.();
  second?.();
  other();
  assert.deepEqual(gates.state(APP), { running: 0, waiting: 0 });
});

test("a writer waits for the readers in flight, and nothing starts while it runs", async () => {
  const gates = new AppGates();
  const reader = await gates.acquire(APP, "read", wait("luz"));
  const writer = gates.acquire(APP, "write", wait("ana"));
  assert.equal(await started(writer), false, "the writer waits for the reader");
  reader();
  const release = await writer;
  const behind = gates.acquire(APP, "read", wait("luz"));
  const alsoBehind = gates.acquire(APP, "write", wait("ana"));
  assert.equal(await started(behind), false, "a reader waits for the writer");
  assert.equal(await started(alsoBehind), false, "a second writer waits for the first");
  release();
  (await behind)();
  assert.equal(await started(alsoBehind), true, "the writer starts when the reader that preceded it ends");
  (await alsoBehind)();
  assert.deepEqual(gates.state(APP), { running: 0, waiting: 0 });
});

test("a reader that arrives behind a waiting writer waits behind it", async () => {
  const gates = new AppGates();
  const first = await gates.acquire(APP, "read", wait("luz"));
  const writer = gates.acquire(APP, "write", wait("ana"));
  const late = gates.acquire(APP, "read", wait("luz"));
  assert.equal(await started(late), false, "a reader does not overtake a waiting writer");
  first();
  const release = await writer;
  assert.equal(await started(late), false, "the late reader still waits for the writer to end");
  release();
  (await late)();
});

test("an invocation that waits at most 32 behind an App, and 4 from one actor, then fails with busy", async () => {
  const gates = new AppGates();
  const writer = await gates.acquire(APP, "write", wait("flow-1"));
  const queued: Promise<unknown>[] = [];
  for (let n = 0; n < 4; n++) queued.push(gates.acquire(APP, "read", wait("ana")));
  await assert.rejects(gates.acquire(APP, "read", wait("ana")), GateBusy, "the fifth of one actor");
  assert.equal(gates.state(APP).waiting, 4, "a refused invocation does not wait");
  // Control: another actor still queues.
  for (let n = 0; n < 28; n++) queued.push(gates.acquire(APP, "read", wait(`user-${n}`)));
  assert.equal(gates.state(APP).waiting, 32);
  await assert.rejects(gates.acquire(APP, "read", wait("luz")), GateBusy, "the 33rd invocation");
  assert.equal(gates.state(APP).waiting, 32);
  // The bounds are the org's limits.
  await assert.rejects(gates.acquire(APP, "read", wait("zoe", { queue: 32 })), GateBusy);
  writer();
  for (const release of await Promise.all(queued)) (release as () => void)();
  assert.deepEqual(gates.state(APP), { running: 0, waiting: 0 });
});

test("an applied action waits outside both bounds and never fails with busy", async () => {
  const gates = new AppGates();
  const writer = await gates.acquire(APP, "write", wait("flow-1"));
  const queued = Array.from({ length: 4 }, () => gates.acquire(APP, "read", wait("ana", { queue: 4 })));
  await assert.rejects(
    gates.acquire(APP, "read", wait("ana", { queue: 4 })),
    GateBusy,
    "control: an invocation is full",
  );
  const applied = gates.acquire(APP, "write");
  const more = Array.from({ length: 40 }, () => gates.acquire(APP, "write"));
  assert.equal(gates.state(APP).waiting, 4 + 41);
  writer();
  for (const release of await Promise.all(queued)) (release as () => void)();
  (await applied)();
  for (const release of more) (await release)();
  assert.deepEqual(gates.state(APP), { running: 0, waiting: 0 });
});

test("an invocation that has not started within its limit fails with busy and frees its place", async () => {
  const gates = new AppGates();
  const writer = await gates.acquire(APP, "write", wait("ana"));
  const late = gates.acquire(APP, "read", wait("luz", { startMs: 20 }));
  const behind = gates.acquire(APP, "read", wait("zoe"));
  await assert.rejects(late, GateBusy);
  assert.equal(gates.state(APP).waiting, 1);
  writer();
  (await behind)();
  // Control: an invocation that starts in time is not failed afterwards.
  const prompt = await gates.acquire(APP, "write", wait("ana", { startMs: 20 }));
  await new Promise((resolve) => setTimeout(resolve, 40));
  prompt();
});

test("a writer that gave up lets the readers behind it start", async () => {
  const gates = new AppGates();
  const reader = await gates.acquire(APP, "read", wait("luz"));
  const impatient = gates.acquire(APP, "write", wait("ana", { startMs: 20 }));
  const behind = gates.acquire(APP, "read", wait("zoe"));
  assert.equal(await started(behind), false);
  await assert.rejects(impatient, GateBusy);
  (await behind)();
  reader();
  assert.deepEqual(gates.state(APP), { running: 0, waiting: 0 });
});

test("a waiter whose deadline passed before its timer ran fails with busy when a slot frees", async () => {
  let now = 0;
  const gates = new AppGates(() => now);
  const writer = await gates.acquire(APP, "write", wait("ana"));
  const late = gates.acquire(APP, "write", wait("luz", { startMs: 1_000 }));
  const next = gates.acquire(APP, "write", wait("zoe"));
  // The clock passes the deadline and the release runs in the same turn, before the overdue timer callback.
  now = 1_500;
  writer();
  await assert.rejects(late, GateBusy);
  // The one behind it starts, so the expired waiter did not take the slot.
  (await next)();
  assert.deepEqual(gates.state(APP), { running: 0, waiting: 0 });
});

test("a waiter whose deadline has not passed starts when a slot frees, with the clock controlled", async () => {
  let now = 0;
  const gates = new AppGates(() => now);
  const writer = await gates.acquire(APP, "write", wait("ana"));
  const prompt = gates.acquire(APP, "write", wait("luz", { startMs: 1_000 }));
  now = 999;
  writer();
  (await prompt)();
  assert.deepEqual(gates.state(APP), { running: 0, waiting: 0 });
});

test("releasing a hold twice does not free the App for another", async () => {
  const gates = new AppGates();
  const first = await gates.acquire(APP, "write", wait("ana"));
  const second = gates.acquire(APP, "write", wait("ana"));
  first();
  const release = await second;
  first();
  const third = gates.acquire(APP, "write", wait("ana"));
  assert.equal(await started(third), false, "the stale release did not free the second writer's hold");
  release();
  (await third)();
});
