import type { CallResult } from "./guest.ts";
import type { AppId, BundleId, ProcessId, WorkspaceId } from "./ids.ts";
import type { JsonValue } from "./json.ts";
import type { Runtime } from "./store-api.ts";

export interface GuestCalls {
  /**
   * Bound by the kernel to one process. The driver cannot pass a process id. `invocation` is the id that the kernel
   * minted for the `invoke` that caused the call. The kernel stops the process when it is not in flight.
   */
  call(invocation: string, binding: string, method: string, args: JsonValue[]): Promise<CallResult>;
}

export type ProcessLimits = {
  memoryBytes: number;
  cpus: number;
  pids: number;
  frameBytes: number;
  maxConcurrentCalls: number;
  maxCallsPerSecond: number;
  invokeMs: number;
  stderrBytes: number;
};

export const DEFAULT_LIMITS: ProcessLimits = {
  memoryBytes: 256 * 1024 * 1024,
  cpus: 1,
  pids: 64,
  frameBytes: 1024 * 1024,
  maxConcurrentCalls: 16,
  maxCallsPerSecond: 200,
  invokeMs: 30_000,
  stderrBytes: 1024 * 1024,
};

export type HostLimits = {
  workspaceProcesses: number;
  workspaceBundleBytes: number;
  hostProcesses: number;
  minFreeDiskFraction: number;
};

export const DEFAULT_HOST_LIMITS: HostLimits = {
  workspaceProcesses: 20,
  workspaceBundleBytes: 200 * 1024 * 1024,
  hostProcesses: 200,
  minFreeDiskFraction: 0.1,
};

export type ProcessBundle = { id: BundleId; entry: string; files: ReadonlyMap<string, Uint8Array> };

export type ProcessSpec = {
  processId: ProcessId;
  appId: AppId;
  workspaceId: WorkspaceId;
  runtime: Runtime;
  /** Paths already validated by the kernel. */
  bundle: ProcessBundle;
  /** Names only. */
  bindings: readonly string[];
  limits: ProcessLimits;
};

export type ExitReason = "stopped" | "exited" | "oom" | "timeout" | "protocol_violation";

export interface ProcessHandle {
  /**
   * `invocation` is the random id that the kernel minted. Every capability call of this invoke names it.
   *
   * `ended` closes admission for `invocation`. The driver calls it synchronously, in the same tick in which it takes the
   * `result` frame (or fires the timeout) of this invoke, before it handles any later frame and before it settles the
   * promise. Resolving the promise is not enough: its continuation runs after the frames that share the chunk, and a
   * `call` among them would still be admitted.
   */
  invoke(invocation: string, method: string, args: JsonValue[], ended: () => void): Promise<JsonValue>;
  stop(): Promise<void>;
  readonly exited: Promise<ExitReason>;
}

export interface RuntimeDriver {
  readonly runtime: Runtime;
  spawn(spec: ProcessSpec, kernel: GuestCalls): Promise<ProcessHandle>;
  shutdown(): Promise<void>;
}

/** An error that crosses a boundary: a code and a short message, never a host path or a stack. */
export class GuestError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "GuestError";
    delete this.stack;
  }
}

/** The guest runtime found no callable method. An error thrown by the App arrives as a plain GuestError. */
export class GuestMethodNotFound extends GuestError {
  constructor() {
    super("unknown_method", "Método desconocido.");
    this.name = "GuestMethodNotFound";
  }
}

/**
 * The driver's own timeout of an invoke: it fired, and the driver ends the process. An App cannot raise it. The error
 * code `timeout` an App sets crosses the boundary as a plain `GuestError`, so the kernel tells the two apart by class.
 */
export class InvokeTimeout extends GuestError {
  constructor() {
    super("timeout", "La app no respondió a tiempo.");
    this.name = "InvokeTimeout";
  }
}

/**
 * The driver's own signal that the process exited while an invoke was in flight. An App cannot raise it. A guest error
 * with the same message stays a plain `GuestError`, so the kernel tells the two apart by class.
 */
export class DriverInterrupted extends GuestError {
  constructor() {
    super("process_exited", "El proceso terminó.");
    this.name = "DriverInterrupted";
  }
}
