import { randomUUID } from "node:crypto";
import type {
  AppId,
  BundleId,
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
import {
  DriverInterrupted,
  GuestError,
  GuestMethodNotFound,
  InvokeTimeout,
  parseJsonValue,
  StoreInputError,
} from "@ag-os/protocol";
import { type ChangeSet, ChangeSetBuilder } from "./change-sets.ts";
import { type Scope, scopeOf } from "./identity-store.ts";
import { CallLimiter, GateBusy, type GateRelease } from "./limits.ts";
import {
  type AccessDecision,
  actorOf,
  gateKey,
  type InvocationActor,
  isReadOnly,
  isUnknownOutcome,
  REFUSALS,
  type Store,
} from "./store.ts";

/** Codes of a call of `init` that leave its write unapplied: a needed approval, or a kernel failure. */
const SETUP_BLOCKING = new Set(["approval_required", "internal", "sql_timeout", "sql_worker"]);

export type KernelOptions = {
  limits?: Partial<ProcessLimits>;
  clock?: () => number;
};

/** What the kernel binds to an `invoke` besides the process and the method. */
export type InvocationContext = {
  /** Who caused it. The default is the person who holds the scope, as the owner. */
  actor?: InvocationActor | undefined;
  /** True for a view. No write goes through, whoever asks. An invocation of a reader is read-only whatever this says. */
  readOnly?: boolean | undefined;
  /** The decision of the route. The kernel asks it when a queued invocation starts, and `dispatch` before each write. */
  access?: (() => AccessDecision) | undefined;
  /** Receives the sealed set after the accepted calls settle, including when the App method fails. */
  onReadSet?: ((reads: ChangeSet) => void) | undefined;
  /** The id the kernel minted, before the guest runs. */
  onInvocation?: ((invocationId: string) => void) | undefined;
  /** Each capability call as the kernel recorded it, after that call's audit row is written. */
  onCall?: ((record: { status: string; code?: string }) => void) | undefined;
};

/** What a flow step learns from one invocation. The kernel classifies the failure. The reducer decides the step. */
export type FlowAttempt =
  | { status: "done"; value: JsonValue; unknownWrite: boolean; invocationId: string }
  | { status: "failed"; message: string; unknownWrite: boolean; invocationId: string }
  | { status: "silent"; unknownWrite: boolean; invocationId: string }
  | { status: "busy" };

export const BUSY_MESSAGE = "La app está ocupada. Intenta de nuevo en un momento.";

/** The App has too many invocations waiting, or this one waited as long as an invoke may run. */
export class AppBusyError extends StoreInputError {
  constructor() {
    super(BUSY_MESSAGE);
  }
}

/** A refusal with a code that a route can answer with, so that it does not become a bare error of the App. */
export class RefusedError extends StoreInputError {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** The decision of the route denied a person whose invocation waited. It carries the answer that the route gives. */
export class AccessDeniedError extends RefusedError {}

/** The App did not answer within the invoke limit. The driver has ended the process. */
export class InvokeTimeoutError extends StoreInputError {}

/** The process exited during an invocation. The class is the driver's, as with `InvokeTimeoutError`. */
export class DriverInterruptedError extends StoreInputError {}

/**
 * The process left the registry before this invocation called the App. Nothing this call does can have applied, so the
 * caller may start another process. An interruption after the call was admitted is `DriverInterruptedError`.
 */
export class ProcessGoneError extends StoreInputError {
  constructor() {
    super("Proceso no disponible.");
    this.name = "ProcessGoneError";
  }
}

// C0 and C1 controls, so a message from an app cannot drive the terminal that prints it.
const CONTROL_CHARS = /\p{Cc}/gu;

/** The method that the kernel runs once for each Bundle. No caller invokes it by name. */
const INIT = "init";

/** One `invoke` in flight on a process. Its calls are admitted while `open`, and each one is tracked until it settles. */
type Invocation = {
  actor: InvocationActor;
  readOnly: boolean;
  access: (() => AccessDecision) | undefined;
  open: boolean;
  accepted: Set<Promise<unknown>>;
  reads: ChangeSetBuilder;
  onReadSet?: InvocationContext["onReadSet"];
  onCall?: InvocationContext["onCall"];
  /** Set on `init`: whether a write of it needed an approval that nobody can give. */
  setup?: { blocked: "approval_required" | "internal" | undefined };
};

type Running = {
  scope: Scope;
  info: ProcessInfo;
  handle: ProcessHandle;
  /** The Bundle that this process runs. `init` runs once for each. */
  bundle: BundleId;
  /** The limits of this process, after the kernel's own. The wait for the writer gate ends at `invokeMs`. */
  limits: ProcessLimits;
  /** Set once `init` is done for `bundle`, so that a warm process asks the store no more. */
  initDone: boolean;
  /** The invocations in flight on this process, by the id that the kernel minted. Another process has its own map. */
  invocations: Map<string, Invocation>;
};

/** The process of an App that the Shell, the App Gateway, and flows share. One for each org and App. */
type AppProcess = {
  scope: Scope;
  id: Promise<ProcessId>;
  active: number;
  expire: boolean;
  timer?: NodeJS.Timeout;
  stopping?: Promise<void>;
};

export type RunOptions = {
  /** The decision of the route. See `InvocationContext.access`. */
  access?: (() => AccessDecision) | undefined;
  /** Stop the process after a minute with no invocation, as the Shell and the App Gateway do. */
  expireWhenIdle?: boolean;
  /** Run a view: no write goes through, the owner's included. */
  readOnly?: boolean;
  onReadSet?: InvocationContext["onReadSet"];
  /** Who caused the invocation. The Shell and the gateway omit it. A flow step sets it. */
  actor?: InvocationActor;
  onInvocation?: InvocationContext["onInvocation"];
  onCall?: InvocationContext["onCall"];
};

/** Bookkeeping for one `runApp` attempt. Not part of what the Shell and the gateway pass. */
type Admission = {
  /** This attempt already replaced a process that exited before the App was called. */
  reResolved?: boolean;
  /** When the workspace is full, stop one idle cached process and try once. A flow step asks for this. */
  reclaimIdle?: boolean;
  reclaimed?: boolean;
};

const NO_INVOCATION = {
  status: "error",
  code: "no_invocation",
  message: "La llamada no pertenece a una invocación en curso.",
} as const;

/** The key of the per-actor bound of the writer gate: a user id for a person, a flow id for a flow. */
function waiterOf(actor: InvocationActor): string {
  switch (actor.kind) {
    case "person":
      return `user:${actor.userId}`;
    case "flow":
      return `flow:${actor.flowId}`;
    case "lifecycle":
      return "kernel";
  }
}

/**
 * The refusals of the kernel that an App may let propagate out of an invocation. The caller gets the code with the
 * kernel's own text, which read-through sharing needs to tell a reader why a write did not happen.
 */
const PROPAGATED = ["read_only_caller"] as const satisfies readonly (keyof typeof REFUSALS)[];

/** What the caller of an invocation sees of a failure: the message of the App, and no more. */
function failure(error: unknown): StoreInputError {
  const refused = PROPAGATED.find((code) => error instanceof GuestError && error.code === code);
  if (refused) return new RefusedError(refused, REFUSALS[refused]);
  const message = error instanceof GuestError ? error.message.replace(CONTROL_CHARS, "") : "La app no respondió.";
  // The class is the driver's. An App that sets the code `timeout` or the exit message itself reaches here as a plain GuestError.
  if (error instanceof InvokeTimeout) return new InvokeTimeoutError(message);
  if (error instanceof DriverInterrupted) return new DriverInterruptedError(message);
  return new StoreInputError(message);
}

const isWorkspaceLimit = (error: unknown) =>
  error instanceof StoreInputError && error.message === "Límite de procesos del workspace alcanzado.";

const silent = (error: unknown) =>
  error instanceof StoreInputError &&
  (error.message === "La app no respondió." ||
    error.message === "Proceso no disponible." ||
    error.message === "La app no pudo iniciar.");

/** `init` runs on behalf of the owner or of a flow, never of a recipient. */
const mayRunInit = (actor: InvocationActor) =>
  actor.kind === "flow" || (actor.kind === "person" && actor.level === "owner");

/** Starts, invokes, and stops processes. Drivers carry the calls; every capability call goes to Store.dispatch. */
export class Kernel {
  #store: Store;
  #drivers: Partial<Record<Runtime, () => RuntimeDriver>>;
  #limits: Partial<ProcessLimits>;
  #clock: (() => number) | undefined;
  #started = new Map<Runtime, RuntimeDriver>();
  #running = new Map<ProcessId, Running>();
  #apps = new Map<string, AppProcess>();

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
        // Classify before the call: a grant revoked while it runs must not turn a write of `init` into a read.
        const setupWrite = live.setup !== undefined && this.#store.isWriteCall(org, process.id, binding, method);
        const result = await this.#store.dispatch(org, process.id, binding, method, args, live.actor, {
          readOnly: live.readOnly,
          access: live.access,
          reads: live.reads,
          onCall: live.onCall,
        });
        // A write of `init` that the kernel refused or could not finish did not apply, whatever the App does with it.
        // A failed read is the App's to handle.
        if (live.setup && setupWrite && result.status === "error" && SETUP_BLOCKING.has(result.code)) {
          live.setup.blocked ??= result.code === "approval_required" ? "approval_required" : "internal";
        }
        return result;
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
    this.#running.set(process.id, {
      scope,
      info: process,
      handle: started,
      bundle: bundle.id,
      limits,
      initDone: false,
      invocations,
    });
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
   * Runs one method of an App. The kernel mints the id of the invocation and binds its context to it. The actor is the
   * person who holds `scope` unless the context names another, as a flow step will.
   *
   * The invocation takes the gate of the App, not of the process. A read-only invocation runs beside the others that
   * are read-only. One that may write runs alone, and holds the gate until the calls it accepted have settled.
   */
  async invoke(
    scope: Scope,
    processId: unknown,
    method: unknown,
    args: unknown,
    context: InvocationContext = {},
  ): Promise<JsonValue> {
    let running: Running;
    try {
      running = this.#find(scope, processId);
    } catch (error) {
      if (error instanceof StoreInputError && error.message === "Proceso no disponible.") throw new ProcessGoneError();
      throw error;
    }
    const parsed = parseJsonValue(args);
    if (typeof method !== "string" || !parsed.ok || !Array.isArray(parsed.value)) {
      throw new StoreInputError("Argumentos no válidos.");
    }
    // `init` belongs to the lifecycle. Called by name it would run again, under a caller and with arguments.
    if (method === INIT) throw new RefusedError("reserved_method", "El método init está reservado para el kernel.");
    const { org } = scopeOf(scope);
    let actor = context.actor ?? actorOf(running.scope);
    let readOnly = isReadOnly(actor, context.readOnly);
    // Once access narrows, later route decisions cannot restore write access to this invocation.
    let lapsed: AccessDeniedError | undefined;
    let level = actor.kind === "person" ? actor.level : "owner";
    const decide = context.access;
    const access =
      decide &&
      ((): AccessDecision => {
        if (lapsed) return { status: "denied", code: lapsed.code, message: lapsed.message };
        const decision = decide();
        if (decision.status === "denied") {
          lapsed = new AccessDeniedError(decision.code, decision.message);
          return decision;
        }
        if (level === "owner" || decision.level === "reader") level = decision.level;
        return { status: "allowed", level };
      });
    const wait = this.#store.gateWait(org, waiterOf(actor), running.limits.invokeMs);
    let release: GateRelease;
    try {
      release = await this.#store.gates.acquire(gateKey(org, running.info.appId), readOnly ? "read" : "write", wait);
    } catch (error) {
      throw error instanceof GateBusy ? new AppBusyError() : error;
    }
    try {
      // The process may have ended while the invocation waited. The App has not been called, so nothing applied.
      if (this.#running.get(running.info.id) !== running) throw new ProcessGoneError();
      const decision = access?.();
      if (lapsed) throw lapsed;
      this.#requireSqlReconciled(org, running.info.appId);
      // The level of now decides, but only toward less: an invocation that took the gate as a reader stays one.
      if (decision?.status === "allowed" && actor.kind === "person") actor = { ...actor, level: decision.level };
      readOnly ||= isReadOnly(actor);
      let result: JsonValue;
      try {
        if (!readOnly && mayRunInit(actor)) await this.#init(running, org, running.info.appId);
        result = await this.#guest(
          running,
          {
            actor,
            readOnly,
            access,
            onReadSet: context.onReadSet,
            onCall: context.onCall,
            onInvocation: context.onInvocation,
          },
          method,
          parsed.value,
        );
      } catch (error) {
        // A timeout is the driver's and ends the process whatever the person's access.
        throw error instanceof InvokeTimeoutError ? error : (lapsed ?? error);
      }
      if (lapsed) throw lapsed;
      return result;
    } finally {
      release();
    }
  }

  /** Runs `init` before the first write-capable invocation of the owner or of a flow on a Bundle that it has not run for. */
  async #init(running: Running, org: OrgId, app: AppId): Promise<void> {
    if (running.initDone) return;
    if (!this.#store.initPending(org, app, running.bundle)) {
      running.initDone = true;
      return;
    }
    const setup: { blocked: "approval_required" | "internal" | undefined } = { blocked: undefined };
    try {
      await this.#call(running, { actor: { kind: "lifecycle" }, readOnly: false, access: undefined, setup }, INIT, []);
    } catch (error) {
      if (error instanceof InvokeTimeout) throw failure(error);
      // An App with no `init` is done at once. A failed `init` stays pending and runs again before the next invocation.
      if (!(error instanceof GuestMethodNotFound) && !setup.blocked) throw failure(error);
    }
    // A write of `init` that needed an approval, or that the kernel could not finish, did not apply.
    if (setup.blocked) throw new RefusedError(setup.blocked, REFUSALS[setup.blocked]);
    this.#requireSqlReconciled(org, app);
    this.#store.recordInit(org, app, running.bundle);
    running.initDone = true;
  }

  #requireSqlReconciled(org: OrgId, app: AppId): void {
    if (!this.#store.reconcileAppSqlEffects(org, app)) throw new RefusedError("internal", REFUSALS.internal);
  }

  /** One invocation on a process that the caller already admitted. It does not take the gate. */
  async #guest(
    running: Running,
    context: Pick<Invocation, "actor" | "readOnly" | "access" | "setup" | "onReadSet" | "onCall"> &
      Pick<InvocationContext, "onInvocation">,
    method: string,
    args: JsonValue[],
  ): Promise<JsonValue> {
    try {
      return await this.#call(running, context, method, args);
    } catch (error) {
      throw failure(error);
    }
  }

  async #call(
    running: Running,
    context: Pick<Invocation, "actor" | "readOnly" | "access" | "setup" | "onReadSet" | "onCall"> &
      Pick<InvocationContext, "onInvocation">,
    method: string,
    args: JsonValue[],
  ): Promise<JsonValue> {
    const invocation = randomUUID();
    context.onInvocation?.(invocation);
    const live: Invocation = {
      ...context,
      open: true,
      accepted: new Set(),
      reads: new ChangeSetBuilder(scopeOf(running.scope).org, running.info.appId),
    };
    running.invocations.set(invocation, live);
    try {
      const result = parseJsonValue(
        await running.handle.invoke(invocation, method, args, () => {
          live.open = false;
        }),
      );
      if (!result.ok) throw new GuestError("invalid_result", "La app devolvió un valor no válido.");
      return result.value;
    } finally {
      // A result or a timeout ends the invocation. A later call that names it is a violation. The driver has already
      // closed admission through `ended`, in the tick of the result frame; closing here covers a driver that fails
      // before it takes one. The calls that the kernel already accepted settle before the invoke resolves.
      live.open = false;
      await Promise.allSettled([...live.accepted]);
      running.invocations.delete(invocation);
      const reads = live.reads.seal();
      live.onReadSet?.(reads);
    }
  }

  /**
   * Stops one cached process in this App's workspace that has no invocation in flight and nothing draining, so a start
   * that hit the workspace limit can try again. A process that is still working is left alone.
   */
  async #reclaimIdle(scope: Scope, appId: AppId): Promise<boolean> {
    const { org } = scopeOf(scope);
    const apps = this.#store.listApps(scope);
    const wanted = apps.find((item) => item.id === appId);
    if (!wanted) return false;
    for (const [key, cached] of this.#apps) {
      if (!key.startsWith(`${org}:`) || cached.active !== 0 || cached.stopping) continue;
      const cachedAppId = key.slice(org.length + 1) as AppId;
      const info = apps.find((item) => item.id === cachedAppId);
      if (info?.workspaceId !== wanted.workspaceId) continue;
      let processId: ProcessId;
      try {
        processId = await cached.id;
      } catch {
        continue;
      }
      const running = this.#running.get(processId);
      if (!running) continue;
      const draining = [...running.invocations.values()].some(
        (invocation) => invocation.open || invocation.accepted.size > 0,
      );
      if (running.invocations.size > 0 || draining) continue;
      clearTimeout(cached.timer);
      if (this.#apps.get(key) === cached) this.#apps.delete(key);
      await this.stopProcess(cached.scope, processId).catch(() => {});
      return true;
    }
    return false;
  }

  /**
   * Runs a method of an App in the process that the org keeps for it, and starts one when there is none. The Shell, the
   * App Gateway, and flows share these processes. An error of the App, `busy`, and a refusal leave the process
   * running. It ends when it exits, when an invocation times out, on a violation, or after a minute with no use when
   * the caller asks for it.
   */
  async runApp(
    scope: Scope,
    appId: AppId,
    method: string,
    args: JsonValue[],
    options: RunOptions = {},
    admission: Admission = {},
  ): Promise<JsonValue> {
    const { org } = scopeOf(scope);
    const key = `${org}:${appId}`;
    const stop = (current: AppProcess) => current.id.then((id) => this.stopProcess(current.scope, id)).catch(() => {});
    const forget = (current: AppProcess) => {
      if (this.#apps.get(key) === current) this.#apps.delete(key);
      clearTimeout(current.timer);
    };
    let current = this.#apps.get(key);
    if (current?.stopping) {
      await current.stopping;
      return this.runApp(scope, appId, method, args, options, admission);
    }
    if (current && scopeOf(current.scope).actor !== scopeOf(scope).actor) {
      forget(current);
      void stop(current);
      current = undefined;
    }
    if (!current) {
      current = {
        scope,
        id: this.startApp(scope, appId).then((process) => process.id),
        active: 0,
        expire: false,
      };
      this.#apps.set(key, current);
    }
    const running = current;
    clearTimeout(running.timer);
    running.expire ||= options.expireWhenIdle === true;
    running.active++;
    let id: ProcessId | undefined;
    try {
      id = await running.id;
      return await this.invoke(scope, id, method, args, {
        actor: options.actor,
        readOnly: options.readOnly === true,
        access: options.access,
        onReadSet: options.onReadSet,
        onInvocation: options.onInvocation,
        onCall: options.onCall,
      });
    } catch (error) {
      // A start that failed, or a process that ended, is forgotten so that the next call starts another.
      if (id === undefined || !this.#running.has(id)) forget(running);
      else if (error instanceof InvokeTimeoutError) {
        forget(running);
        void stop(running);
      }
      // The id was stale before the App ran. Start the process the org keeps now, once.
      if (error instanceof ProcessGoneError && !admission.reResolved) {
        forget(running);
        return this.runApp(scope, appId, method, args, options, { ...admission, reResolved: true });
      }
      if (isWorkspaceLimit(error) && admission.reclaimIdle && !admission.reclaimed) {
        forget(running);
        if (await this.#reclaimIdle(scope, appId)) {
          return this.runApp(scope, appId, method, args, options, { ...admission, reclaimed: true });
        }
      }
      throw error;
    } finally {
      if (--running.active === 0 && running.expire && this.#apps.get(key) === running) {
        running.timer = setTimeout(() => {
          running.stopping = stop(running).then(() => forget(running));
        }, 60_000).unref();
      }
    }
  }

  /**
   * One step of a flow. The invocation uses the flow actor and the owner's scope, through the same registry as the
   * Shell. `onInvocation` runs when the kernel mints the id, before the guest runs. The result says whether a drained
   * call was an unknown write, from the kernel's record of that call.
   */
  async runForFlow(
    scope: Scope,
    appId: AppId,
    method: string,
    args: JsonValue[],
    actor: InvocationActor,
    onInvocation?: (invocationId: string) => void,
  ): Promise<FlowAttempt> {
    let invocationId = "";
    let unknownWrite = false;
    try {
      const value = await this.runApp(
        scope,
        appId,
        method,
        args,
        {
          actor,
          // A process that only flows use goes idle like a Shell one, so finished flows free their slots.
          expireWhenIdle: true,
          onInvocation: (id) => {
            invocationId = id;
            onInvocation?.(id);
          },
          onCall: (record) => {
            if (isUnknownOutcome(record)) unknownWrite = true;
          },
        },
        { reclaimIdle: true },
      );
      return { status: "done", value, unknownWrite, invocationId };
    } catch (error) {
      if (error instanceof AppBusyError) return { status: "busy" };
      if (error instanceof InvokeTimeoutError || error instanceof DriverInterruptedError || silent(error)) {
        return { status: "silent", unknownWrite, invocationId };
      }
      const message = error instanceof Error ? error.message : "La app no completó el paso.";
      return { status: "failed", message, unknownWrite, invocationId };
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
