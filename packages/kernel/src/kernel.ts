import type {
  GuestCalls,
  JsonValue,
  OrgId,
  ProcessHandle,
  ProcessId,
  ProcessInfo,
  ProcessLimits,
  Runtime,
  RuntimeDriver,
} from "@ag-os/protocol";
import { DEFAULT_LIMITS, GuestError, parseJsonValue, StoreInputError } from "@ag-os/protocol";
import { CallLimiter } from "./limits.ts";
import type { Store } from "./store.ts";

export type KernelOptions = {
  limits?: Partial<ProcessLimits>;
  clock?: () => number;
};

// C0 and C1 controls, so a message from an app cannot drive the terminal that prints it.
const CONTROL_CHARS = /\p{Cc}/gu;

type Running = { org: OrgId; info: ProcessInfo; handle: ProcessHandle };

/** Starts, invokes, and stops processes. Drivers carry the calls; every capability call goes to Store.dispatch. */
export class Kernel {
  #store: Store;
  #drivers: Partial<Record<Runtime, () => RuntimeDriver>>;
  #limits: ProcessLimits;
  #clock: (() => number) | undefined;
  #started = new Map<Runtime, RuntimeDriver>();
  #running = new Map<ProcessId, Running>();

  constructor(store: Store, drivers: Partial<Record<Runtime, () => RuntimeDriver>>, options: KernelOptions = {}) {
    this.#store = store;
    this.#drivers = drivers;
    this.#limits = { ...DEFAULT_LIMITS, ...options.limits };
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

  async startApp(org: OrgId, appId: unknown): Promise<ProcessInfo> {
    const { process, runtime, bundle, bindings } = this.#store.startProcess(org, appId);
    const clock = this.#clock ?? (() => performance.now());
    const limiter = new CallLimiter(this.#limits.maxConcurrentCalls, this.#limits.maxCallsPerSecond, clock);
    const lastRefusalAudit = new Map<string, number>();
    const calls: GuestCalls = {
      call: async (binding, method, args) => {
        const slot = limiter.acquire();
        if (!slot.ok) {
          const now = clock();
          const prev = lastRefusalAudit.get(slot.code);
          if (prev === undefined || now - prev >= 1000) {
            lastRefusalAudit.set(slot.code, now);
            this.#store.recordCapabilityRefusal(org, process.id, binding, method, slot.code);
          }
          return { status: "error", code: slot.code, message: slot.message };
        }
        try {
          await Promise.resolve();
          return await this.#store.dispatch(org, process.id, binding, method, args);
        } finally {
          slot.release();
        }
      },
    };
    let handle: ProcessHandle;
    try {
      handle = await this.#driver(runtime).spawn(
        { processId: process.id, appId: process.appId, runtime, bundle, bindings, limits: this.#limits },
        calls,
      );
    } catch (error) {
      const reason = error instanceof GuestError ? error.code : "start_failed";
      this.#store.endProcess(org, process.id, reason);
      throw new StoreInputError("La app no pudo iniciar.");
    }
    this.#running.set(process.id, { org, info: process, handle });
    void handle.exited.then((reason) => {
      if (this.#running.get(process.id)?.handle !== handle) return;
      this.#running.delete(process.id);
      this.#store.endProcess(org, process.id, reason);
    });
    return process;
  }

  #find(org: OrgId, processId: unknown): Running {
    const running = typeof processId === "string" ? this.#running.get(processId as ProcessId) : undefined;
    if (!running || running.org !== org) throw new StoreInputError("Proceso no disponible.");
    return running;
  }

  async invoke(org: OrgId, processId: unknown, method: unknown, args: unknown): Promise<JsonValue> {
    const { handle } = this.#find(org, processId);
    const parsed = parseJsonValue(args);
    if (typeof method !== "string" || !parsed.ok || !Array.isArray(parsed.value)) {
      throw new StoreInputError("Argumentos no válidos.");
    }
    try {
      const result = parseJsonValue(await handle.invoke(method, parsed.value));
      if (!result.ok) throw new GuestError("invalid_result", "La app devolvió un valor no válido.");
      return result.value;
    } catch (error) {
      throw new StoreInputError(
        error instanceof GuestError ? error.message.replace(CONTROL_CHARS, "") : "La app no respondió.",
      );
    }
  }

  async stopProcess(org: OrgId, processId: unknown): Promise<ProcessInfo> {
    const running = this.#find(org, processId);
    this.#running.delete(running.info.id);
    try {
      await running.handle.stop();
    } finally {
      this.#store.endProcess(org, running.info.id, "stopped");
    }
    return running.info;
  }

  async shutdown(): Promise<void> {
    for (const running of [...this.#running.values()]) await this.stopProcess(running.org, running.info.id);
    for (const driver of this.#started.values()) await driver.shutdown();
    this.#started.clear();
  }
}
