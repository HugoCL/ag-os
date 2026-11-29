import { performance } from "node:perf_hooks";

export type CallLimitError = {
  ok: false;
  code: "too_many_concurrent_calls" | "rate_limited";
  message: string;
};

export type CallSlot = { ok: true; release(): void } | CallLimitError;

/**
 * Per-process concurrency and token-bucket rate limiter for guest capability calls.
 * Concurrency is checked before consuming a rate token so refused bursts do not drain the bucket.
 */
export class CallLimiter {
  #maxConcurrent: number;
  #maxPerSecond: number;
  #clock: () => number;
  #inFlight = 0;
  #tokens: number;
  #lastRefillMs: number;

  constructor(maxConcurrent: number, maxPerSecond: number, clock: () => number = () => performance.now()) {
    this.#maxConcurrent = maxConcurrent;
    this.#maxPerSecond = maxPerSecond;
    this.#clock = clock;
    this.#tokens = maxPerSecond;
    this.#lastRefillMs = clock();
  }

  get inFlight(): number {
    return this.#inFlight;
  }

  acquire(): CallSlot {
    if (this.#inFlight >= this.#maxConcurrent) {
      return { ok: false, code: "too_many_concurrent_calls", message: "Demasiadas llamadas concurrentes." };
    }
    const now = this.#clock();
    const elapsed = Math.max(0, now - this.#lastRefillMs);
    this.#tokens = Math.min(this.#maxPerSecond, this.#tokens + (elapsed / 1000) * this.#maxPerSecond);
    this.#lastRefillMs = now;
    if (this.#tokens < 1) {
      return { ok: false, code: "rate_limited", message: "Límite de llamadas excedido." };
    }
    this.#tokens -= 1;
    this.#inFlight += 1;
    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        this.#inFlight -= 1;
      },
    };
  }
}
