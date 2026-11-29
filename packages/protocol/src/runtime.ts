import type { CallResult } from "./guest.ts";
import type { AppId, BundleId, ProcessId } from "./ids.ts";
import type { JsonValue } from "./json.ts";
import type { Runtime } from "./store-api.ts";

export interface GuestCalls {
  /** Bound by the kernel to one process. The driver cannot pass a process id. */
  call(binding: string, method: string, args: JsonValue[]): Promise<CallResult>;
}

export type ProcessLimits = {
  memoryBytes: number;
  cpus: number;
  pids: number;
  frameBytes: number;
  invokeMs: number;
  stderrBytes: number;
};

export const DEFAULT_LIMITS: ProcessLimits = {
  memoryBytes: 256 * 1024 * 1024,
  cpus: 1,
  pids: 64,
  frameBytes: 1024 * 1024,
  invokeMs: 30_000,
  stderrBytes: 1024 * 1024,
};

export type ProcessBundle = { id: BundleId; entry: string; files: ReadonlyMap<string, Uint8Array> };

export type ProcessSpec = {
  processId: ProcessId;
  appId: AppId;
  runtime: Runtime;
  /** Paths already validated by the kernel. */
  bundle: ProcessBundle;
  /** Names only. */
  bindings: readonly string[];
  limits: ProcessLimits;
};

export type ExitReason = "stopped" | "exited" | "protocol_violation";

export interface ProcessHandle {
  invoke(method: string, args: JsonValue[]): Promise<JsonValue>;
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
