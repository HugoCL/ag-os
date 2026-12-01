import { type ChildProcessByStdio, execFile, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { dirname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { promisify } from "node:util";
import type {
  CallResult,
  ExitReason,
  GuestCalls,
  JsonValue,
  ProcessHandle,
  ProcessId,
  ProcessLimits,
  ProcessSpec,
  RuntimeDriver,
  WorkspaceId,
} from "@ag-os/protocol";
import { bundlePath, DriverInterrupted, GuestError, GuestMethodNotFound, InvokeTimeout } from "@ag-os/protocol";
import { type SupervisorFrame, SupervisorFrameReader } from "./protocol.ts";

const run = promisify(execFile);
const require = createRequire(import.meta.url);
const WORKERD_BIN = join(dirname(require.resolve("workerd/package.json")), "bin", "workerd");
const HERE = new URL("./", import.meta.url);

const START_MS = 30_000;
const PING_MS = 250;
const MAX_UNREAD_BYTES = 16 * 1024 * 1024;
const MIN_WORKSPACE_PIDS = 256;
/** The module that supervisor.js generates around the app. Keep this name in sync with supervisor.js. */
const SHIM_MODULE = "__agos_entry.js";
const NOT_RUNNING = () => new GuestError("process_stopped", "El proceso no está en ejecución.");

export type IsolateDriverOptions = {
  /** The OCI runtime that Docker uses, from the AGOS_CONTAINER_RUNTIME setting. */
  runtime: string;
  /** Private directory for image build contexts and logs. */
  workDir: string;
  /** Private directory for per-workspace stderr logs (defaults to `<workDir>/logs`). */
  logDir?: string;
  baseImage?: string;
  /** False only for conformance controls: the same container with every restriction off. */
  sandbox?: boolean;
  controlNetwork?: string;
};

type SerializedBundle = {
  entry: string;
  bindings: string[];
  files: Record<string, string>;
  control: boolean;
};

function configCapnp(includeControlNet: boolean): string {
  const netBinding = includeControlNet ? '\n          (name = "NET", service = "open-network"),' : "";
  const netService = includeControlNet
    ? '\n    ( name = "open-network", network = (allow = ["public", "private", "local"], tlsOptions = (trustBrowserCas = true)) ),'
    : "";
  return `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  v8Flags = ["--max-old-space-size=48", "--max-semi-space-size=2", "--optimize-for-size"],
  services = [
    ( name = "supervisor",
      worker = (
        modules = [(name = "supervisor.js", esModule = embed "supervisor.js")],
        compatibilityDate = "2026-06-01",
        compatibilityFlags = ["nodejs_compat"],
        bindings = [
          (name = "LOADER", workerLoader = (id = "apps")),
          (name = "KERNEL", service = "kernel"),
          (name = "AUTH_TOKEN", fromEnvironment = "AGOS_SUPERVISOR_TOKEN"),
          (name = "KERNEL_TOKEN", fromEnvironment = "AGOS_KERNEL_TOKEN"),${netBinding}
        ],
        globalOutbound = "no-network",
      ) ),
    ( name = "kernel", external = (address = "unix:/tmp/k.sock", http = ()) ),
    ( name = "no-network", network = (allow = []) ),${netService}
  ],
  sockets = [
    ( name = "supervisor", address = "unix:/tmp/s.sock", http = (), service = "supervisor" ),
  ],
);
`;
}

/** The docker run flags for one workspace boundary container. Exported so tests can verify restrictions. */
export function isolateContainerArgs(
  workspaceId: WorkspaceId,
  options: {
    runtime: string;
    image: string;
    name: string;
    sandbox: boolean;
    limits: ProcessLimits;
    controlNetwork?: string | undefined;
  },
): string[] {
  const { limits } = options;
  const pids = Math.max(limits.pids, MIN_WORKSPACE_PIDS);
  const common = [
    "run",
    "-i",
    "--rm",
    "--log-driver",
    "none",
    "--name",
    options.name,
    "--label",
    `agos.workspace=${workspaceId}`,
    "--runtime",
    options.runtime,
    "--pids-limit",
    String(pids),
    "--memory",
    String(limits.memoryBytes),
    "--memory-swap",
    String(limits.memoryBytes),
    "--cpus",
    String(limits.cpus),
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=16m",
  ];
  const restrictions = options.sandbox
    ? [
        "--network",
        "none",
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--user",
        "65534:65534",
      ]
    : [
        ...(options.controlNetwork === undefined
          ? ["--add-host", "host.docker.internal:host-gateway"]
          : ["--network", options.controlNetwork]),
        "--security-opt",
        "seccomp=unconfined",
        "--user",
        "0:0",
      ];
  return [...common, ...restrictions, options.image];
}

async function buildImage(workDir: string, baseImage: string): Promise<string> {
  const relaySource = readFileSync(new URL("relay.mjs", HERE), "utf8");
  const supervisorSource = readFileSync(new URL("supervisor.js", HERE), "utf8");
  const configSandbox = configCapnp(false);
  const configControl = configCapnp(true);
  const dockerfile = `FROM ${baseImage}
RUN mkdir -p /etc/ssl/certs && node -e 'console.log(require("node:tls").rootCertificates.join("\\n"))' > /etc/ssl/certs/ca-certificates.crt
COPY workerd relay.mjs supervisor.js config.capnp config-control.capnp /boundary/
USER 65534:65534
ENTRYPOINT ["node", "/boundary/relay.mjs"]
`;
  const hash = createHash("sha256")
    .update(dockerfile)
    .update(relaySource)
    .update(supervisorSource)
    .update(configSandbox)
    .update(configControl)
    .update(readFileSync(WORKERD_BIN));
  const image = `agos-isolate:${hash.digest("hex").slice(0, 16)}`;
  try {
    await run("docker", ["image", "inspect", image]);
    return image;
  } catch {}
  const context = mkdtempSync(join(workDir, "isolate-image-"));
  try {
    writeFileSync(join(context, "Dockerfile"), dockerfile);
    copyFileSync(WORKERD_BIN, join(context, "workerd"));
    writeFileSync(join(context, "relay.mjs"), relaySource, { mode: 0o644 });
    writeFileSync(join(context, "supervisor.js"), supervisorSource, { mode: 0o644 });
    writeFileSync(join(context, "config.capnp"), configSandbox, { mode: 0o644 });
    writeFileSync(join(context, "config-control.capnp"), configControl, { mode: 0o644 });
    await run("docker", ["build", "--network=none", "-q", "-t", image, context]);
    return image;
  } finally {
    rmSync(context, { recursive: true, force: true });
  }
}

function serializeBundle(spec: ProcessSpec, control: boolean): SerializedBundle {
  const decoder = new TextDecoder();
  const files: Record<string, string> = {};
  for (const [path, bytes] of spec.bundle.files) {
    if (bundlePath(path) !== path) throw new Error("Ruta de bundle no válida.");
    if (path === SHIM_MODULE) {
      throw new GuestError(
        "invalid_bundle",
        `El bundle no puede incluir ${SHIM_MODULE}: el runtime isolate lo reserva.`,
      );
    }
    const text = decoder.decode(bytes);
    files[path] = path.endsWith(".ts") ? stripTypeScriptTypes(text) : text;
  }
  return {
    entry: spec.bundle.entry,
    bindings: [...spec.bindings],
    files,
    control,
  };
}

type PendingRequest = {
  resolve(value: CallResult): void;
  reject(error: Error): void;
  processId: ProcessId;
};

/**
 * Host-side channel to one workspace boundary container.
 * Accepts capability calls ONLY for processes registered on this channel.
 */
export class WorkspaceChannel {
  readonly closed: Promise<ExitReason>;
  #child: ChildProcessByStdio<Writable, Readable, Readable>;
  #name: string;
  #frameBytes: number;
  #reader: SupervisorFrameReader;
  #processes = new Map<ProcessId, GuestCalls>();
  #loads = new Map<number, PendingRequest>();
  #invokes = new Map<number, PendingRequest>();
  /** Invokes that a stop settled, whose late `invoke_result` the relay may still send. The channel ignores those. */
  #abandoned = new Set<number>();
  #pings = new Map<number, (ok: boolean) => void>();
  #nextId = 0;
  #alive = true;
  #reason: ExitReason | undefined;
  #inFlightAtClose: Set<ProcessId> | undefined;
  #ready: { resolve(): void; reject(error: Error): void } | undefined;

  constructor(
    child: ChildProcessByStdio<Writable, Readable, Readable>,
    name: string,
    limits: Pick<ProcessLimits, "frameBytes" | "stderrBytes">,
    stderrLogPath?: string,
  ) {
    this.#child = child;
    this.#name = name;
    this.#frameBytes = limits.frameBytes;
    this.#reader = new SupervisorFrameReader(limits.frameBytes);

    let stderrWritten = 0;
    let stderrFd: number | undefined;
    let sawHeapOom = false;
    const closeStderr = () => {
      if (stderrFd !== undefined) {
        try {
          closeSync(stderrFd);
        } catch {}
        stderrFd = undefined;
      }
    };
    child.stderr.on("data", (chunk: Buffer) => {
      if (!sawHeapOom && chunk.byteLength < 65_536) {
        const text = chunk.toString("utf8");
        if (text.includes("JavaScript heap out of memory") || text.includes("Reached heap limit")) sawHeapOom = true;
      }
      const remaining = limits.stderrBytes - stderrWritten;
      if (remaining <= 0) {
        closeStderr();
        return;
      }
      const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
      stderrWritten += slice.byteLength;
      if (stderrLogPath !== undefined && slice.byteLength > 0) {
        try {
          stderrFd ??= openSync(stderrLogPath, "w", 0o600);
          writeSync(stderrFd, slice);
        } catch {
          closeStderr();
        }
      }
      if (stderrWritten >= limits.stderrBytes) closeStderr();
    });
    child.stdin.on("error", () => {});
    child.stdout.on("data", (chunk: Buffer) => {
      if (!this.#alive) return;
      try {
        for (const frame of this.#reader.push(chunk)) {
          if (!this.#alive) return;
          this.#receive(frame);
        }
      } catch {
        void this.kill("protocol_violation");
      }
    });
    this.closed = new Promise((resolve) => {
      child.once("close", (code, signal) => {
        closeStderr();
        this.#alive = false;
        this.#inFlightAtClose = this.inFlightProcessIds();
        const reason =
          this.#reason ?? (code === 137 || signal === "SIGKILL" || (code === 134 && sawHeapOom) ? "oom" : "exited");
        this.#ready?.reject(new GuestError(reason === "exited" ? "start_failed" : reason, "La app no pudo iniciar."));
        for (const pending of [...this.#loads.values(), ...this.#invokes.values()]) {
          pending.reject(new DriverInterrupted());
        }
        this.#loads.clear();
        this.#invokes.clear();
        this.#abandoned.clear();
        for (const resolvePing of this.#pings.values()) resolvePing(false);
        this.#pings.clear();
        resolve(reason);
      });
    });
  }

  get alive(): boolean {
    return this.#alive;
  }

  /** How many settled invokes the channel still waits to hear of from the relay. A test reads it. */
  get abandonedCount(): number {
    return this.#abandoned.size;
  }

  /** Registers a process's bound GuestCalls on this workspace channel. */
  registerProcess(processId: ProcessId, kernel: GuestCalls) {
    this.#processes.set(processId, kernel);
  }

  /**
   * Removes a process from this workspace channel so any future call naming it is refused, and settles its pending
   * invokes: each is rejected, its timer is cleared, and `ended` runs. Left pending, the timer of an invoke would fire
   * after the stop and restart the workspace under the sibling processes. An invoke that already started may have
   * committed, so the rejection is the driver's interruption, not a guest error the kernel can treat as a failure.
   */
  unregisterProcess(processId: ProcessId) {
    this.#processes.delete(processId);
    for (const [id, pending] of [...this.#invokes]) {
      if (pending.processId !== processId) continue;
      this.#invokes.delete(id);
      this.#abandoned.add(id);
      pending.reject(new DriverInterrupted());
    }
    // The relay keeps the invocation ids that it answered for the process. It can drop them now.
    if (this.#alive) this.#writeRaw({ type: "forget", processId });
  }

  /** Process IDs that currently have (or had at close) an in-flight load or invoke on this channel. */
  inFlightProcessIds(): Set<ProcessId> {
    if (this.#inFlightAtClose) return new Set(this.#inFlightAtClose);
    const ids = new Set<ProcessId>();
    for (const pending of this.#loads.values()) ids.add(pending.processId);
    for (const pending of this.#invokes.values()) ids.add(pending.processId);
    return ids;
  }

  start(supervisorToken: string, kernelToken: string, control: boolean): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => void this.kill("exited"), START_MS);
      this.#ready = {
        resolve: () => {
          clearTimeout(timer);
          this.#ready = undefined;
          resolve();
        },
        reject: (error) => {
          clearTimeout(timer);
          this.#ready = undefined;
          reject(error);
        },
      };
      this.#writeRaw({ type: "init", supervisorToken, kernelToken, control });
    });
  }

  #writeRaw(payload: unknown, checkFrameLimit = false) {
    const line = `${JSON.stringify(payload)}\n`;
    if (checkFrameLimit && Buffer.byteLength(line) > this.#frameBytes) {
      throw new GuestError("limit_exceeded", "Trama demasiado grande.");
    }
    this.#child.stdin.write(line);
    if (this.#child.stdin.writableLength > MAX_UNREAD_BYTES) void this.kill("protocol_violation");
  }

  #receive(frame: SupervisorFrame) {
    if (frame.type === "ready" && this.#ready) return this.#ready.resolve();
    if (frame.type === "exited") {
      const oom = frame.code === 137 || frame.signal === "SIGKILL";
      void this.kill(oom ? "oom" : "exited");
      return;
    }
    if (frame.type === "pong" && this.#pings.has(frame.id)) {
      const done = this.#pings.get(frame.id);
      this.#pings.delete(frame.id);
      done?.(frame.ok);
      return;
    }
    if (frame.type === "load_result" && this.#loads.has(frame.id)) {
      const pending = this.#loads.get(frame.id);
      this.#loads.delete(frame.id);
      pending?.resolve(frame.result);
      return;
    }
    if (frame.type === "invoke_result" && this.#abandoned.delete(frame.id)) return;
    // The relay cancelled the request of a process that stopped. The id may be gone already, as for an invoke that timed out.
    if (frame.type === "invoke_cancelled" && !this.#invokes.has(frame.id)) {
      this.#abandoned.delete(frame.id);
      return;
    }
    if (frame.type === "invoke_result" && this.#invokes.has(frame.id)) {
      const pending = this.#invokes.get(frame.id);
      this.#invokes.delete(frame.id);
      if (frame.result.status === "method_not_found") pending?.reject(new GuestMethodNotFound());
      else pending?.resolve(frame.result);
      return;
    }
    if (frame.type === "call") {
      void this.#answerCall(
        frame.id,
        frame.processId as ProcessId,
        frame.invocation,
        frame.binding,
        frame.method,
        frame.args,
      );
      return;
    }
    void this.kill("protocol_violation");
  }

  async #answerCall(
    id: number,
    processId: ProcessId,
    invocation: string,
    binding: string,
    method: string,
    args: JsonValue[],
  ) {
    if (!this.#alive) return;
    // Accept calls ONLY for a process started on this channel. Calls naming another workspace or a container process
    // are not in this.#processes and are refused immediately.
    const kernel = this.#processes.get(processId);
    let result: CallResult;
    if (!kernel) {
      result = { status: "error", code: "unknown_process", message: "Proceso no disponible." };
    } else {
      try {
        result = await kernel.call(invocation, binding, method, args);
      } catch {
        result = { status: "error", code: "internal", message: "Error interno del kernel." };
      }
    }
    if (!this.#alive) return;
    try {
      this.#writeRaw({ type: "call_result", id, result }, true);
    } catch {
      this.#writeRaw({
        type: "call_result",
        id,
        result: { status: "error", code: "limit_exceeded", message: "Resultado demasiado grande." },
      });
    }
  }

  ping(timeoutMs = PING_MS): Promise<boolean> {
    if (!this.#alive) return Promise.resolve(false);
    return new Promise((resolve) => {
      const id = this.#nextId++;
      const timer = setTimeout(() => {
        this.#pings.delete(id);
        resolve(false);
      }, timeoutMs);
      this.#pings.set(id, (ok) => {
        clearTimeout(timer);
        resolve(ok);
      });
      this.#writeRaw({ type: "ping", id });
    });
  }

  load(processId: ProcessId, spec: SerializedBundle): Promise<CallResult> {
    if (!this.#alive) return Promise.reject(new GuestError("start_failed", "La app no pudo iniciar."));
    return new Promise((resolve, reject) => {
      const id = this.#nextId++;
      const timer = setTimeout(() => {
        this.#loads.delete(id);
        reject(new GuestError("timeout", "La app no respondió a tiempo."));
        void this.kill("timeout");
      }, START_MS);
      this.#loads.set(id, {
        processId,
        resolve: (result) => {
          clearTimeout(timer);
          resolve(result);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.#writeRaw({ type: "load", id, processId, spec });
    });
  }

  invoke(
    processId: ProcessId,
    invocation: string,
    method: string,
    args: JsonValue[],
    invokeMs: number,
    ended: () => void,
  ): Promise<CallResult> {
    if (!this.#alive) return Promise.reject(NOT_RUNNING());
    return new Promise((resolve, reject) => {
      const id = this.#nextId++;
      // `#receive` handles every frame of a chunk before a continuation runs, so `ended` runs in the tick of the
      // `invoke_result` frame and the kernel closes admission before it sees a `call` frame that follows.
      const timer = setTimeout(() => {
        this.#invokes.delete(id);
        ended();
        reject(new InvokeTimeout());
      }, invokeMs);
      this.#invokes.set(id, {
        processId,
        resolve: (result) => {
          clearTimeout(timer);
          ended();
          resolve(result);
        },
        reject: (error) => {
          clearTimeout(timer);
          ended();
          reject(error);
        },
      });
      try {
        this.#writeRaw({ type: "invoke", id, processId, invocation, method, args }, true);
      } catch {
        this.#invokes.delete(id);
        clearTimeout(timer);
        reject(new GuestError("invalid_arguments", "Argumentos no válidos."));
      }
    });
  }

  async kill(reason: ExitReason): Promise<void> {
    if (!this.#alive) return;
    this.#reason ??= reason;
    this.#alive = false;
    if (this.#name) await run("docker", ["rm", "-f", this.#name]).catch(() => {});
    this.#child.kill("SIGKILL");
  }
}

type LiveProcessEntry = {
  spec: ProcessSpec;
  serialized: SerializedBundle;
  kernel: GuestCalls;
  loadedOn: WorkspaceChannel | undefined;
  alive: boolean;
  terminate(reason: ExitReason): void;
};

function containerLimitsDiffer(a: ProcessLimits, b: ProcessLimits): boolean {
  return (
    a.memoryBytes !== b.memoryBytes ||
    a.cpus !== b.cpus ||
    a.frameBytes !== b.frameBytes ||
    a.stderrBytes !== b.stderrBytes
  );
}

type WorkspaceBoxOptions = Pick<IsolateDriverOptions, "runtime" | "controlNetwork"> & {
  logDir: string;
  sandbox: boolean;
  getImage: () => Promise<string>;
};

class WorkspaceBox {
  #workspaceId: WorkspaceId;
  #options: WorkspaceBoxOptions;
  #channel: WorkspaceChannel | undefined;
  #channelLimits: ProcessLimits | undefined;
  #pendingChannel: WorkspaceChannel | undefined;
  #starting: Promise<WorkspaceChannel> | undefined;
  #processes = new Map<ProcessId, LiveProcessEntry>();
  #closed = false;

  constructor(workspaceId: WorkspaceId, options: WorkspaceBoxOptions) {
    this.#workspaceId = workspaceId;
    this.#options = options;
  }

  #effectiveLimits(fallback: ProcessLimits): ProcessLimits {
    const active = [...this.#processes.values()].filter((entry) => entry.alive);
    if (active.length === 0) return fallback;
    let memoryBytes = Number.POSITIVE_INFINITY;
    let cpus = Number.POSITIVE_INFINITY;
    let frameBytes = Number.POSITIVE_INFINITY;
    let stderrBytes = Number.POSITIVE_INFINITY;
    for (const entry of active) {
      memoryBytes = Math.min(memoryBytes, entry.spec.limits.memoryBytes);
      cpus = Math.min(cpus, entry.spec.limits.cpus);
      frameBytes = Math.min(frameBytes, entry.spec.limits.frameBytes);
      stderrBytes = Math.min(stderrBytes, entry.spec.limits.stderrBytes);
    }
    return { ...fallback, memoryBytes, cpus, frameBytes, stderrBytes };
  }

  async ensureChannel(limits: ProcessLimits): Promise<WorkspaceChannel> {
    if (this.#closed) throw new GuestError("start_failed", "La app no pudo iniciar.");
    if (this.#starting) {
      await this.#starting.catch(() => {});
      if (this.#closed) throw new GuestError("start_failed", "La app no pudo iniciar.");
    }
    const desired = this.#effectiveLimits(limits);
    if (this.#channel?.alive) {
      if (!this.#channelLimits || !containerLimitsDiffer(this.#channelLimits, desired)) {
        return this.#channel;
      }
      await this.restartContainer("stopped");
      return await this.ensureChannel(desired);
    }
    if (!this.#starting) {
      this.#starting = this.#startContainer(desired).finally(() => {
        this.#starting = undefined;
      });
    }
    return await this.#starting;
  }

  async #startContainer(limits: ProcessLimits): Promise<WorkspaceChannel> {
    const image = await this.#options.getImage();
    if (this.#closed) throw new GuestError("start_failed", "La app no pudo iniciar.");
    mkdirSync(this.#options.logDir, { recursive: true, mode: 0o700 });
    const name = `agos-iso-${randomUUID()}`;
    const args = isolateContainerArgs(this.#workspaceId, {
      runtime: this.#options.runtime,
      image,
      name,
      sandbox: this.#options.sandbox,
      controlNetwork: this.#options.controlNetwork,
      limits,
    });
    const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] });
    const stderrLogPath = join(this.#options.logDir, `${this.#workspaceId}.stderr.log`);
    const channel = new WorkspaceChannel(child, name, limits, stderrLogPath);
    this.#pendingChannel = channel;
    const supervisorToken = randomBytes(32).toString("hex");
    const kernelToken = randomBytes(32).toString("hex");
    try {
      await channel.start(supervisorToken, kernelToken, !this.#options.sandbox);
      if (this.#closed) {
        await channel.kill("stopped");
        throw new GuestError("start_failed", "La app no pudo iniciar.");
      }
    } catch (error) {
      await channel.kill(this.#closed ? "stopped" : "exited");
      throw error;
    } finally {
      if (this.#pendingChannel === channel) this.#pendingChannel = undefined;
    }
    this.#channel = channel;
    this.#channelLimits = limits;
    // Register all surviving processes on the fresh channel so capability calls work immediately upon reload.
    for (const [processId, entry] of this.#processes) {
      if (entry.alive) channel.registerProcess(processId, entry.kernel);
    }
    void channel.closed.then((reason) => {
      if (this.#channel === channel) {
        this.#channel = undefined;
        this.#channelLimits = undefined;
      }
      if (this.#closed || reason === "stopped") return;
      // Terminate processes that were actively running when the container crashed (e.g. OOM or protocol violation).
      // Idle sibling processes remain alive and will transparently reload when the container restarts.
      const inFlight = channel.inFlightProcessIds();
      for (const processId of inFlight) {
        const entry = this.#processes.get(processId);
        if (entry?.alive) entry.terminate(reason);
      }
    });
    return channel;
  }

  async ensureLoaded(entry: LiveProcessEntry): Promise<WorkspaceChannel> {
    const channel = await this.ensureChannel(entry.spec.limits);
    // The process may have stopped while the channel started. Registering it now would revive a retired process.
    if (!entry.alive) throw NOT_RUNNING();
    if (entry.loadedOn === channel) return channel;
    channel.registerProcess(entry.spec.processId, entry.kernel);
    const result = await channel.load(entry.spec.processId, entry.serialized);
    if (result.status !== "done") {
      throw new GuestError(
        result.status === "error" ? result.code : "start_failed",
        result.status === "error" ? result.message : "La app no pudo iniciar.",
      );
    }
    entry.loadedOn = channel;
    return channel;
  }

  async spawn(spec: ProcessSpec, kernel: GuestCalls): Promise<ProcessHandle> {
    const serialized = serializeBundle(spec, !this.#options.sandbox);
    let resolveExit!: (reason: ExitReason) => void;
    const exited = new Promise<ExitReason>((resolve) => {
      resolveExit = resolve;
    });
    const entry: LiveProcessEntry = {
      spec,
      serialized,
      kernel,
      loadedOn: undefined,
      alive: true,
      terminate: (reason: ExitReason) => {
        if (!entry.alive) return;
        entry.alive = false;
        this.#processes.delete(spec.processId);
        this.#channel?.unregisterProcess(spec.processId);
        resolveExit(reason);
      },
    };
    this.#processes.set(spec.processId, entry);
    try {
      await this.ensureLoaded(entry);
    } catch (error) {
      entry.terminate(error instanceof GuestError && error.code === "timeout" ? "timeout" : "exited");
      if (this.#processes.size === 0) await this.stopContainer("stopped");
      throw error;
    }

    const box = this;
    return {
      exited,
      async invoke(invocation: string, method: string, args: JsonValue[], ended: () => void): Promise<JsonValue> {
        if (!entry.alive) throw NOT_RUNNING();
        let channel: WorkspaceChannel;
        try {
          channel = await box.ensureLoaded(entry);
        } catch (error) {
          if (!entry.alive) throw NOT_RUNNING();
          throw error;
        }
        // A stop during the load must not send the invoke: nothing would settle it.
        if (!entry.alive) throw NOT_RUNNING();
        let result: CallResult;
        try {
          result = await channel.invoke(spec.processId, invocation, method, args, spec.limits.invokeMs, ended);
        } catch (error) {
          // A process that stopped meanwhile has no invoke left to time out: its stop settled them and a restart now
          // would only interrupt the siblings.
          if (error instanceof InvokeTimeout && entry.alive) {
            // workerd cannot cancel a single dynamic worker; restart the workspace container to end a busy loop.
            // Pass "stopped" so sibling processes with in-flight calls are not terminated by the restart.
            entry.terminate("timeout");
            await box.restartContainer("stopped");
          }
          throw error;
        }
        if (result.status === "done") return result.value;
        throw new GuestError(
          result.status === "error" ? result.code : "app_error",
          result.status === "error" ? result.message : "La app falló.",
        );
      },
      async stop(): Promise<void> {
        if (!entry.alive) {
          await exited;
          return;
        }
        entry.terminate("stopped");
        if (box.#processes.size === 0) {
          await box.stopContainer("stopped");
        } else if (box.#channel?.alive) {
          // If the stopped app left workerd stuck in a busy loop, ping times out and we restart the workspace container.
          const responsive = await box.#channel.ping();
          if (!responsive) await box.restartContainer("stopped");
        }
        await exited;
      },
    };
  }

  async stopContainer(reason: ExitReason): Promise<void> {
    const channel = this.#channel;
    this.#channel = undefined;
    this.#channelLimits = undefined;
    if (channel) {
      await channel.kill(reason);
      await channel.closed;
    }
  }

  async restartContainer(reason: ExitReason): Promise<void> {
    for (const entry of this.#processes.values()) entry.loadedOn = undefined;
    await this.stopContainer(reason);
  }

  async shutdown(): Promise<void> {
    this.#closed = true;
    for (const entry of [...this.#processes.values()]) entry.terminate("stopped");
    const pending = this.#pendingChannel;
    if (pending) await pending.kill("stopped");
    if (this.#starting) await this.#starting.catch(() => {});
    await this.stopContainer("stopped");
  }
}

export function createIsolateDriver(options: IsolateDriverOptions): RuntimeDriver {
  const sandbox = options.sandbox ?? true;
  const logDir = options.logDir ?? join(options.workDir, "logs");
  let image: Promise<string> | undefined;
  const getImage = () => {
    image ??= buildImage(options.workDir, options.baseImage ?? "node:26-slim");
    image.catch(() => {
      image = undefined;
    });
    return image;
  };
  const workspaces = new Map<WorkspaceId, WorkspaceBox>();
  let closed = false;

  return {
    runtime: "isolate",
    async spawn(spec: ProcessSpec, kernel: GuestCalls): Promise<ProcessHandle> {
      if (closed) throw new GuestError("start_failed", "La app no pudo iniciar.");
      let box = workspaces.get(spec.workspaceId);
      if (!box) {
        box = new WorkspaceBox(spec.workspaceId, { ...options, logDir, sandbox, getImage });
        workspaces.set(spec.workspaceId, box);
      }
      return await box.spawn(spec, kernel);
    },
    async shutdown(): Promise<void> {
      closed = true;
      await Promise.all([...workspaces.values()].map((box) => box.shutdown()));
      workspaces.clear();
    },
  };
}
