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

/** The invocation did not start: too many wait for the App, or this one waited as long as an invoke may run. */
export class GateBusy extends Error {}

export type GateMode = "read" | "write";
/** Ends a hold of the gate. Calling it again does nothing. */
export type GateRelease = () => void;
/** How an invocation may wait. The actor is the user id of a person, or the flow id of a flow. */
export type GateWait = { actor: string; queue: number; perActor: number; startMs: number };

type Waiter = {
  mode: GateMode;
  actor: string | undefined;
  timer: NodeJS.Timeout | undefined;
  /** When the wait ends, on the gate's monotonic clock. An invocation has one. The timer is only the wake-up. */
  deadline: number | undefined;
  start(release: GateRelease): void;
  fail(error: GateBusy): void;
};

type Gate = { readers: number; writing: boolean; queue: Waiter[] };

/**
 * One gate for each key, which is an org and an App. Readers run together. A writer runs alone: it starts when nothing
 * else is in flight, and nothing starts until it ends. Waiters start in arrival order, so a reader that arrives behind
 * a waiting writer waits behind it and a stream of readers cannot starve a writer.
 */
export class AppGates {
  #gates = new Map<string, Gate>();
  #clock: () => number;

  constructor(clock: () => number = () => performance.now()) {
    this.#clock = clock;
  }

  /**
   * Resolves when the caller may run. With `wait`, the caller is an invocation: it fails with `GateBusy` when
   * `queue` invocations already wait for the App, when `perActor` of them are of its actor, or when it has not
   * started after `startMs`. Without `wait` it queues for as long as it takes, outside every bound. `wait` runs only
   * when the caller has to queue, so an App that nobody else uses pays for no lookup of the org's limits.
   */
  acquire(key: string, mode: GateMode, wait?: () => GateWait): Promise<GateRelease> {
    const held = this.#gates.get(key) ?? { readers: 0, writing: false, queue: [] };
    this.#gates.set(key, held);
    if (held.queue.length === 0 && this.#canStart(held, mode)) return Promise.resolve(this.#enter(key, held, mode));
    const bounds = wait?.();
    if (bounds) {
      const waiting = held.queue.filter((waiter) => waiter.actor !== undefined);
      if (
        waiting.length >= bounds.queue ||
        waiting.filter((waiter) => waiter.actor === bounds.actor).length >= bounds.perActor
      ) {
        this.#retire(key, held);
        return Promise.reject(new GateBusy());
      }
    }
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        mode,
        actor: bounds?.actor,
        timer: undefined,
        deadline: bounds && this.#clock() + bounds.startMs,
        start: resolve,
        fail: reject,
      };
      if (bounds) {
        waiter.timer = setTimeout(() => {
          held.queue.splice(held.queue.indexOf(waiter), 1);
          waiter.fail(new GateBusy());
          // A writer that gave up may have been the only thing that held back the readers behind it.
          this.#admit(key, held);
        }, bounds.startMs);
      }
      held.queue.push(waiter);
    });
  }

  /** The holders of a key and the callers that wait for it. */
  state(key: string): { running: number; waiting: number } {
    const gate = this.#gates.get(key);
    return { running: gate ? gate.readers + Number(gate.writing) : 0, waiting: gate?.queue.length ?? 0 };
  }

  #canStart(gate: Gate, mode: GateMode): boolean {
    return mode === "read" ? !gate.writing : !gate.writing && gate.readers === 0;
  }

  #enter(key: string, gate: Gate, mode: GateMode): GateRelease {
    if (mode === "read") gate.readers++;
    else gate.writing = true;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (mode === "read") gate.readers--;
      else gate.writing = false;
      this.#admit(key, gate);
    };
  }

  #admit(key: string, gate: Gate): void {
    for (let head = gate.queue[0]; head && this.#canStart(gate, head.mode); head = gate.queue[0]) {
      gate.queue.shift();
      clearTimeout(head.timer);
      // The timer may be overdue: a release that ran first must not start a waiter whose time is up.
      if (head.deadline !== undefined && this.#clock() >= head.deadline) head.fail(new GateBusy());
      else head.start(this.#enter(key, gate, head.mode));
    }
    this.#retire(key, gate);
  }

  #retire(key: string, gate: Gate): void {
    if (gate.readers === 0 && !gate.writing && gate.queue.length === 0 && this.#gates.get(key) === gate) {
      this.#gates.delete(key);
    }
  }
}
