import assert from "node:assert/strict";
import { test } from "node:test";
import { CallLimiter } from "./limits.ts";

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
