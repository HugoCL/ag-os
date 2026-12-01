import { type ChildProcessByStdio, execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { promisify } from "node:util";
import type {
  CallResult,
  ExitReason,
  Frame,
  GuestCalls,
  JsonValue,
  ProcessHandle,
  ProcessLimits,
  ProcessSpec,
  RuntimeDriver,
} from "@ag-os/protocol";
import { bundlePath, encodeFrame, FrameReader, GuestError, GuestMethodNotFound, InvokeTimeout } from "@ag-os/protocol";

const run = promisify(execFile);
const ROOT = new URL("../../../", import.meta.url);
const GUEST_FILES = [
  "packages/guest/src/shim.ts",
  "packages/protocol/src/guest.ts",
  "packages/protocol/src/json.ts",
  "packages/protocol/src/ids.ts",
];
const START_MS = 30_000;
/** Answers a guest has not read yet. Past this it is not reading stdin, and the kernel stops it. */
const MAX_UNREAD_BYTES = 16 * 1024 * 1024;
const NOT_RUNNING = () => new GuestError("process_stopped", "El proceso no está en ejecución.");

export type ContainerDriverOptions = {
  /** The OCI runtime that Docker uses, from the AGOS_CONTAINER_RUNTIME setting. */
  runtime: string;
  /** Private directory for bundle copies and the image build context. */
  workDir: string;
  /** Private directory for per-process stderr logs (defaults to `<workDir>/logs`). */
  logDir?: string;
  baseImage?: string;
  /** False only for conformance controls: the same container with every restriction off. */
  sandbox?: boolean;
  controlNetwork?: string;
};

/** The docker run flags for one process. Exported so a test can read the restrictions. */
export function containerArgs(
  spec: ProcessSpec,
  options: {
    runtime: string;
    image: string;
    codeDir: string;
    name: string;
    sandbox: boolean;
    controlNetwork?: string | undefined;
  },
): string[] {
  const { limits } = spec;
  const common = [
    "run",
    "-i",
    "--rm",
    "--log-driver",
    "none",
    "--name",
    options.name,
    "--label",
    `agos.process=${spec.processId}`,
    "--runtime",
    options.runtime,
    "--pids-limit",
    String(limits.pids),
    "--memory",
    String(limits.memoryBytes),
    "--memory-swap",
    String(limits.memoryBytes),
    "--cpus",
    String(limits.cpus),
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
        "--volume",
        `${options.codeDir}:/app:ro`,
      ]
    : [
        ...(options.controlNetwork === undefined
          ? ["--add-host", "host.docker.internal:host-gateway"]
          : ["--network", options.controlNetwork]),
        "--security-opt",
        "seccomp=unconfined",
        "--user",
        "0:0",
        "--volume",
        `${options.codeDir}:/app:rw`,
      ];
  return [...common, ...restrictions, options.image];
}

function guestFiles(): Map<string, string> {
  const files = new Map(GUEST_FILES.map((path) => [path, readFileSync(new URL(path, ROOT), "utf8")]));
  files.set("package.json", '{ "type": "module" }\n');
  return files;
}

async function buildImage(workDir: string, baseImage: string): Promise<string> {
  const files = guestFiles();
  const dockerfile = `FROM ${baseImage}
COPY guest /guest
USER 65534:65534
ENTRYPOINT ["node", "--disable-warning=ExperimentalWarning", "/guest/packages/guest/src/shim.ts"]
`;
  const hash = createHash("sha256").update(dockerfile);
  for (const [path, text] of [...files].sort(([a], [b]) => a.localeCompare(b))) hash.update(`${path}\0${text}\0`);
  const image = `agos-guest:${hash.digest("hex").slice(0, 16)}`;
  try {
    await run("docker", ["image", "inspect", image]);
    return image;
  } catch {}
  const context = mkdtempSync(join(workDir, "image-"));
  try {
    writeFileSync(join(context, "Dockerfile"), dockerfile);
    for (const [path, text] of files) {
      mkdirSync(dirname(join(context, "guest", path)), { recursive: true });
      writeFileSync(join(context, "guest", path), text, { mode: 0o644 });
    }
    await run("docker", ["build", "--network=none", "-q", "-t", image, context]);
    return image;
  } finally {
    rmSync(context, { recursive: true, force: true });
  }
}

function writeBundle(codeDir: string, files: ProcessSpec["bundle"]["files"]) {
  chmodSync(codeDir, 0o755);
  for (const [path, bytes] of files) {
    if (bundlePath(path) !== path) throw new Error("Ruta de bundle no válida.");
    mkdirSync(dirname(join(codeDir, path)), { recursive: true, mode: 0o755 });
    writeFileSync(join(codeDir, path), bytes, { mode: 0o644 });
  }
}

export class ContainerProcess implements ProcessHandle {
  readonly exited: Promise<ExitReason>;
  #child: ChildProcessByStdio<Writable, Readable, Readable>;
  #name: string;
  #kernel: GuestCalls;
  #frameBytes: number;
  #invokeMs: number;
  #reader: FrameReader;
  #invokes = new Map<number, { resolve(value: JsonValue): void; reject(error: Error): void }>();
  #nextInvoke = 0;
  #reason: ExitReason | undefined;
  #alive = true;
  #ready: { resolve(): void; reject(error: Error): void } | undefined;

  constructor(
    child: ChildProcessByStdio<Writable, Readable, Readable>,
    name: string,
    kernel: GuestCalls,
    limits: Pick<ProcessLimits, "frameBytes" | "invokeMs" | "stderrBytes">,
    stderrLogPath?: string,
  ) {
    this.#child = child;
    this.#name = name;
    this.#kernel = kernel;
    this.#frameBytes = limits.frameBytes;
    this.#invokeMs = limits.invokeMs;
    this.#reader = new FrameReader(limits.frameBytes);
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
        this.#violate();
      }
    });
    this.exited = new Promise((resolve) => {
      child.once("close", (code, signal) => {
        closeStderr();
        this.#alive = false;
        const reason =
          this.#reason ?? (code === 137 || signal === "SIGKILL" || (code === 134 && sawHeapOom) ? "oom" : "exited");
        this.#ready?.reject(new GuestError(reason === "exited" ? "start_failed" : reason, "La app no pudo iniciar."));
        for (const invoke of this.#invokes.values())
          invoke.reject(new GuestError("process_exited", "El proceso terminó."));
        this.#invokes.clear();
        resolve(reason);
      });
    });
  }

  start(entry: string, bindings: readonly string[]): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => void this.#kill("exited"), START_MS);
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
      this.#send({ type: "hello", entry, bindings: [...bindings] });
    });
  }

  #send(frame: Frame) {
    this.#child.stdin.write(encodeFrame(frame, this.#frameBytes));
    if (this.#child.stdin.writableLength > MAX_UNREAD_BYTES) this.#violate();
  }

  #receive(frame: Frame) {
    if (frame.type === "ready" && this.#ready) return this.#ready.resolve();
    if (frame.type === "call") {
      return void this.#answer(frame.id, frame.invocation, frame.binding, frame.method, frame.args);
    }
    // A result frame and a later call frame can share one chunk, and both are handled before any continuation runs. So
    // `resolve` and `reject` call `ended` in this tick, before the next frame.
    if (frame.type === "result" && frame.result.status !== "pending" && this.#invokes.has(frame.id)) {
      const invoke = this.#invokes.get(frame.id);
      this.#invokes.delete(frame.id);
      if (frame.result.status === "done") invoke?.resolve(frame.result.value);
      else if (frame.result.status === "method_not_found") invoke?.reject(new GuestMethodNotFound());
      else invoke?.reject(new GuestError(frame.result.code, frame.result.message));
      return;
    }
    this.#violate();
  }

  async #answer(id: number, invocation: string, binding: string, method: string, args: JsonValue[]) {
    let result: CallResult;
    if (!this.#alive) return;
    try {
      result = await this.#kernel.call(invocation, binding, method, args);
    } catch {
      result = { status: "error", code: "internal", message: "Error interno del kernel." };
    }
    if (!this.#alive) return;
    try {
      this.#send({ type: "result", id, result });
    } catch {
      this.#send({
        type: "result",
        id,
        result: { status: "error", code: "limit_exceeded", message: "Resultado demasiado grande." },
      });
    }
  }

  #violate() {
    void this.#kill("protocol_violation");
  }

  invoke(invocation: string, method: string, args: JsonValue[], ended: () => void): Promise<JsonValue> {
    if (!this.#alive || this.#reason) return Promise.reject(NOT_RUNNING());
    return new Promise((resolve, reject) => {
      const id = this.#nextInvoke++;
      const timer = setTimeout(() => {
        this.#invokes.delete(id);
        ended();
        reject(new InvokeTimeout());
        void this.#kill("timeout");
      }, this.#invokeMs);
      this.#invokes.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          ended();
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          ended();
          reject(error);
        },
      });
      try {
        this.#send({ type: "invoke", id, invocation, method, args });
      } catch {
        this.#invokes.delete(id);
        clearTimeout(timer);
        reject(new GuestError("invalid_arguments", "Argumentos no válidos."));
      }
    });
  }

  async #kill(reason: ExitReason) {
    if (!this.#alive) return;
    this.#reason ??= reason;
    this.#alive = false;
    await run("docker", ["rm", "-f", this.#name]).catch(() => {});
    this.#child.kill("SIGKILL");
  }

  async stop(): Promise<void> {
    await this.#kill("stopped");
    await this.exited;
  }
}

export function createContainerDriver(options: ContainerDriverOptions): RuntimeDriver {
  const sandbox = options.sandbox ?? true;
  const logDir = options.logDir ?? join(options.workDir, "logs");
  let image: Promise<string> | undefined;
  const live = new Set<ContainerProcess>();
  let closed = false;
  return {
    runtime: "container",
    async spawn(spec: ProcessSpec, kernel: GuestCalls): Promise<ProcessHandle> {
      image ??= buildImage(options.workDir, options.baseImage ?? "node:26-alpine");
      image.catch(() => {
        image = undefined;
      });
      if (closed) throw new GuestError("start_failed", "La app no pudo iniciar.");
      mkdirSync(logDir, { recursive: true, mode: 0o700 });
      const name = `agos-${randomUUID()}`;
      const codeDir = mkdtempSync(join(options.workDir, "code-"));
      try {
        writeBundle(codeDir, spec.bundle.files);
        const args = containerArgs(spec, {
          runtime: options.runtime,
          image: await image,
          codeDir,
          name,
          sandbox,
          controlNetwork: options.controlNetwork,
        });
        if (closed) throw new GuestError("start_failed", "La app no pudo iniciar.");
        const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] });
        const stderrLogPath = join(logDir, `${spec.processId}.stderr.log`);
        const handle = new ContainerProcess(child, name, kernel, spec.limits, stderrLogPath);
        live.add(handle);
        void handle.exited.finally(() => {
          live.delete(handle);
          rmSync(codeDir, { recursive: true, force: true });
        });
        try {
          await handle.start(spec.bundle.entry, spec.bindings);
        } catch (error) {
          await handle.stop();
          throw error;
        }
        return handle;
      } catch (error) {
        rmSync(codeDir, { recursive: true, force: true });
        throw error;
      }
    },
    async shutdown() {
      closed = true;
      await Promise.all([...live].map((handle) => handle.stop()));
    },
  };
}
