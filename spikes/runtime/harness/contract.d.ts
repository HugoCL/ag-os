/**
 * Contract between the spike harness (escape.mjs, bench.mjs), the kernel stub and each runtime
 * driver. The harness is written against these shapes and nothing else.
 */

/** A capability the kernel can grant. Only its own enumerable function keys are callable. */
export type Capability = Record<string, (...args: any[]) => unknown>;

export interface AuditEntry {
  processId: string;
  binding: string;
  method: string;
  ok: boolean;
}

export interface Kernel {
  /** Key-value resource held in memory. Keys are opaque strings. Two resourceIds never share data. */
  notes(resourceId: string): Capability & {
    get(key: string): unknown;
    put(key: string, value: unknown): void;
    list(): string[];
  };
  /** SQLite database owned by the kernel, one file per appId under stateDir. Rows are plain objects with JSON-safe values. */
  db(appId: string): Capability & { exec(sql: string, params?: unknown[]): Record<string, unknown>[] };
  /** Absolute host path of the file behind db(appId). */
  dbPath(appId: string): string;
  register(processId: string, grants: Record<string, Capability>): void;
  unregister(processId: string): void;
  revoke(processId: string, binding: string): void;
  /**
   * The only path from guest code to a capability. Rejects an unknown process, an unknown or
   * revoked binding, and any method that is not an own enumerable function key of the granted
   * object. Every attempt appends one AuditEntry.
   */
  dispatch(processId: string, binding: string, method: string, args: unknown[]): Promise<unknown>;
  audit: AuditEntry[];
}

export interface ProcessSpec {
  /** Stable identity of the app. State outlives the process under this id. */
  appId: string;
  /**
   * ES modules by relative specifier. spawn() rejects, before it writes or registers anything,
   * when a key is absolute or has a `..` segment.
   */
  files: Record<string, string>;
  /** Key of `files` whose default export is a class constructed as `new App(env)`. */
  entry: string;
  /** Binding name to capability. Inside the guest, `env[name][method](...args)` returns a promise settled by Kernel.dispatch. */
  grants: Record<string, Capability>;
}

export interface ProcessHandle {
  /** Chosen by the driver, unique per spawn. */
  processId: string;
  /** Calls a method of the guest's App instance. Arguments and results are JSON values. */
  invoke(method: string, args?: unknown[]): Promise<unknown>;
  stop(): Promise<void>;
  /** Milliseconds from spawn() being called to each phase the driver can observe. */
  timings: Record<string, number>;
  /** What bench.mjs samples for memory. */
  memoryTarget: { kind: "pid"; pid: number } | { kind: "container"; name: string };
}

export interface RuntimeDriver {
  name: "workerd" | "docker";
  /**
   * Identity of what ran, copied into the results files. docker: `image` (the image id) and
   * `engine` (the server version). workerd: `binary` (the workerd version).
   */
  info: Record<string, string>;
  spawn(spec: ProcessSpec): Promise<ProcessHandle>;
  shutdown(): Promise<void>;
}

export interface DriverOptions {
  kernel: Kernel;
  /** Scratch directory the driver owns. */
  workDir: string;
  /**
   * Control mode. When true the guest gets unrestricted outbound network and nothing else
   * changes. escape.mjs uses it to prove each network probe works inside that runtime.
   */
  control: boolean;
}

/** kernel/kernel.mjs */
export function createKernel(options: { stateDir: string }): Kernel;

/** drivers/<name>/index.mjs */
export function createDriver(options: DriverOptions): Promise<RuntimeDriver>;
