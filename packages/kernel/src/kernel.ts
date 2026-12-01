import { randomUUID } from "node:crypto";
import type {
  GuestCalls,
  JsonValue,
  ProcessHandle,
  ProcessId,
  ProcessInfo,
  ProcessLimits,
  Runtime,
  RuntimeDriver,
} from "@ag-os/protocol";
import { GuestError, parseJsonValue, StoreInputError } from "@ag-os/protocol";
import { type Scope, scopeOf } from "./identity-store.ts";
import { CallLimiter } from "./limits.ts";
import { actorOf, type InvocationActor, type Store } from "./store.ts";

export type KernelOptions = {
  limits?: Partial<ProcessLimits>;
  clock?: () => number;
};

// C0 and C1 controls, so a message from an app cannot drive the terminal that prints it.
const CONTROL_CHARS = /\p{Cc}/gu;

/** One `invoke` in flight on a process. Its calls are admitted while `open`, and each one is tracked until it settles. */
type Invocation = { actor: InvocationActor; open: boolean; accepted: Set<Promise<unknown>> };

type Running = {
  scope: Scope;
  info: ProcessInfo;
  handle: ProcessHandle;
  /** The invocations in flight on this process, by the id that the kernel minted. Another process has its own map. */
  invocations: Map<string, Invocation>;
};

const NO_INVOCATION = {
  status: "error",
  code: "no_invocation",
  message: "La llamada no pertenece a una invocación en curso.",
} as const;

/** Starts, invokes, and stops processes. Drivers carry the calls; every capability call goes to Store.dispatch. */
export class Kernel {
  #store: Store;
  #drivers: Partial<Record<Runtime, () => RuntimeDriver>>;
  #limits: Partial<ProcessLimits>;
  #clock: (() => number) | undefined;
  #started = new Map<Runtime, RuntimeDriver>();
  #running = new Map<ProcessId, Running>();

  constructor(store: Store, drivers: Partial<Record<Runtime, () => RuntimeDriver>>, options: KernelOptions = {}) {
    this.#store = store;
    this.#drivers = drivers;
    this.#limits = options.limits ?? {};
    this.#clock = options.clock;
    this.#store.reconcileRunningProcesses();
  }

  #driver(runtime: Runtime): RuntimeDriver {
    let driver = this.#started.get(runtime);
    if (!driver) {
      const create = this.#drivers[runtime];
      if (!create) throw new StoreInputError("Runtime no disponible.");
      driver = create();
      this.#started.set(runtime, driver);
    }
    return driver;
  }

  async startApp(scope: Scope, appId: unknown): Promise<ProcessInfo> {
    const { org } = scopeOf(scope);
    const { process, workspaceId, runtime, bundle, bindings, limits } = this.#store.startProcess(scope, appId);
    for (const key of Object.keys(limits) as (keyof ProcessLimits)[]) {
      limits[key] = Math.min(limits[key], this.#limits[key] ?? limits[key]);
    }
    const clock = this.#clock ?? (() => performance.now());
    const limiter = new CallLimiter(limits.maxConcurrentCalls, limits.maxCallsPerSecond, clock);
    const lastRefusalAudit = new Map<string, number>();
    const invocations = new Map<string, Invocation>();
    let handle: ProcessHandle | undefined;
    let violated = false;
    // A call that names no invocation, or one that is not in flight on this process, comes from a peer that neither the
    // shim nor the relay built. The kernel ends the process with the reason of any other violation.
    const violate = (binding: string, method: string) => {
      const running = this.#running.get(process.id);
      const ended = handle !== undefined && running?.invocations !== invocations;
      if (ended || violated) return;
      violated = true;
      this.#running.delete(process.id);
      // The teardown starts before the audit writes, so a write that throws cannot leave the process running. The
      // error still reaches the driver, which answers the guest with `internal`.
      void handle?.stop().catch(() => {});
      try {
        this.#store.recordCapabilityRefusal(org, process.id, binding, method, NO_INVOCATION.code);
      } finally {
        this.#store.endProcess(scope, process.id, "protocol_violation");
      }
    };
    const accept = async (live: Invocation, binding: string, method: string, args: JsonValue[]) => {
      const slot = limiter.acquire();
      if (!slot.ok) {
        const now = clock();
        const prev = lastRefusalAudit.get(slot.code);
        if (prev === undefined || now - prev >= 1000) {
          lastRefusalAudit.set(slot.code, now);
          this.#store.recordCapabilityRefusal(org, process.id, binding, method, slot.code, live.actor);
        }
        return { status: "error", code: slot.code, message: slot.message } as const;
      }
      try {
        await Promise.resolve();
        return await this.#store.dispatch(org, process.id, binding, method, args, live.actor);
      } finally {
        slot.release();
      }
    };
    const calls: GuestCalls = {
      call: async (invocation, binding, method, args) => {
        const live = typeof invocation === "string" ? invocations.get(invocation) : undefined;
        if (!live?.open) {
          violate(binding, method);
          return NO_INVOCATION;
        }
        const work = accept(live, binding, method, args);
        live.accepted.add(work);
        try {
          return await work;
        } finally {
          live.accepted.delete(work);
        }
      },
    };
    try {
      handle = await this.#driver(runtime).spawn(
        { processId: process.id, appId: process.appId, workspaceId, runtime, bundle, bindings, limits },
        calls,
      );
    } catch (error) {
      const reason = error instanceof GuestError ? error.code : "start_failed";
      this.#store.endProcess(scope, process.id, reason);
      throw new StoreInputError("La app no pudo iniciar.");
    }
    if (violated) {
      await handle.stop().catch(() => {});
      throw new StoreInputError("La app no pudo iniciar.");
    }
    const started = handle;
    this.#running.set(process.id, { scope, info: process, handle: started, invocations });
    void started.exited.then((reason) => {
      if (this.#running.get(process.id)?.handle !== started) return;
      this.#running.delete(process.id);
      this.#store.endProcess(scope, process.id, reason);
    });
    return process;
  }

  #find(scope: Scope, processId: unknown): Running {
    const running = typeof processId === "string" ? this.#running.get(processId as ProcessId) : undefined;
    if (running) {
      const { org, actor } = scopeOf(scope);
      const owner = scopeOf(running.scope);
      if (owner.org === org && owner.actor === actor) return running;
    }
    throw new StoreInputError("Proceso no disponible.");
  }

  /**
   * Runs one method of an App. The kernel mints the id of the invocation and binds the actor to it. The actor is the
   * person who holds `scope` unless the caller names another, as a flow step will.
   */
  async invoke(
    scope: Scope,
    processId: unknown,
    method: unknown,
    args: unknown,
    actor?: InvocationActor,
  ): Promise<JsonValue> {
    const running = this.#find(scope, processId);
    const parsed = parseJsonValue(args);
    if (typeof method !== "string" || !parsed.ok || !Array.isArray(parsed.value)) {
      throw new StoreInputError("Argumentos no válidos.");
    }
    const invocation = randomUUID();
    const live: Invocation = { actor: actor ?? actorOf(running.scope), open: true, accepted: new Set() };
    running.invocations.set(invocation, live);
    try {
      const result = parseJsonValue(
        await running.handle.invoke(invocation, method, parsed.value, () => {
          live.open = false;
        }),
      );
      if (!result.ok) throw new GuestError("invalid_result", "La app devolvió un valor no válido.");
      return result.value;
    } catch (error) {
      throw new StoreInputError(
        error instanceof GuestError ? error.message.replace(CONTROL_CHARS, "") : "La app no respondió.",
      );
    } finally {
      // A result or a timeout ends the invocation. A later call that names it is a violation. The driver has already
      // closed admission through `ended`, in the tick of the result frame; closing here covers a driver that fails
      // before it takes one. The calls that the kernel already accepted settle before the invoke resolves.
      live.open = false;
      await Promise.allSettled([...live.accepted]);
      running.invocations.delete(invocation);
    }
  }

  async stopProcess(scope: Scope, processId: unknown): Promise<ProcessInfo> {
    const running = this.#find(scope, processId);
    this.#running.delete(running.info.id);
    try {
      await running.handle.stop();
    } finally {
      this.#store.endProcess(scope, running.info.id, "stopped");
    }
    return running.info;
  }

  async shutdown(): Promise<void> {
    for (const running of [...this.#running.values()]) await this.stopProcess(running.scope, running.info.id);
    for (const driver of this.#started.values()) await driver.shutdown();
    this.#started.clear();
  }
}
