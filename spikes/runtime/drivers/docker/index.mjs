import { execFile, execFileSync, spawn as spawnProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, createWriteStream, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RpcSession, RpcTarget } from "capnweb";
import { validateSpec } from "../validate-spec.mjs";
import { stdioTransport } from "./transport.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const IMAGE_INPUTS = ["Dockerfile", "shim.mjs", "transport.mjs"];

function imageTag() {
  const hash = createHash("sha256");
  for (const file of IMAGE_INPUTS) hash.update(readFileSync(path.join(here, file)));
  hash.update(JSON.parse(readFileSync(path.join(here, "../../node_modules/capnweb/package.json"), "utf8")).version);
  return `agos-spike-guest:${hash.digest("hex").slice(0, 12)}`;
}

function ensureImage(workDir, tag) {
  try {
    execFileSync("docker", ["image", "inspect", tag], { stdio: "ignore" });
    return;
  } catch {}
  const context = path.join(workDir, "image");
  rmSync(context, { recursive: true, force: true });
  mkdirSync(path.join(context, "node_modules"), { recursive: true });
  for (const file of IMAGE_INPUTS) cpSync(path.join(here, file), path.join(context, file));
  cpSync(path.join(here, "../../node_modules/capnweb"), path.join(context, "node_modules/capnweb"), {
    recursive: true,
    dereference: true,
  });
  execFileSync("docker", ["build", "-t", tag, context], { stdio: "inherit" });
}

export async function createDriver({ kernel, workDir, control }) {
  mkdirSync(workDir, { recursive: true });
  const tag = imageTag();
  ensureImage(workDir, tag);
  const info = {
    image: execFileSync("docker", ["image", "inspect", "-f", "{{.Id}}", tag], { encoding: "utf8" }).trim(),
    tag,
    engine: execFileSync("docker", ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8" }).trim(),
  };
  const live = new Set();
  let counter = 0;

  async function spawn(spec) {
    validateSpec(spec);
    const started = performance.now();
    const processId = `${spec.appId}-${counter++}-${randomBytes(4).toString("hex")}`;
    const name = `agos-spike-${processId}`;
    const codeDir = path.join(workDir, "code", processId);
    kernel.register(processId, spec.grants);
    mkdirSync(codeDir, { recursive: true });
    for (const [file, source] of Object.entries(spec.files)) {
      mkdirSync(path.dirname(path.join(codeDir, file)), { recursive: true });
      writeFileSync(path.join(codeDir, file), source);
    }

    const args = [
      "run", "--rm", "-i", "--name", name, "--label", "agos-spike=1",
      ...(control ? [] : ["--network", "none"]),
      "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--user", "65534:65534", "--pids-limit", "64", "--memory", "256m", "--cpus", "1",
      "--tmpfs", "/tmp:rw,noexec,nosuid,size=16m",
      "--mount", `type=bind,src=${codeDir},dst=/app,readonly`,
      tag,
    ];
    const child = spawnProcess("docker", args, { stdio: ["pipe", "pipe", "pipe"] });
    const timings = { containerProcessSpawned: performance.now() - started };
    child.stderr.pipe(createWriteStream(path.join(workDir, `${processId}.log`)));
    const exited = new Promise((resolve) => child.on("exit", resolve));

    let markReady;
    const ready = new Promise((resolve) => (markReady = resolve));
    class KernelMain extends RpcTarget {
      hello() {
        return { entry: spec.entry, bindings: Object.keys(spec.grants) };
      }
      call(binding, method, callArgs) {
        return kernel.dispatch(processId, binding, method, callArgs);
      }
      ready() {
        markReady();
      }
    }
    const session = new RpcSession(stdioTransport(child.stdout, child.stdin), new KernelMain());
    const guest = session.getRemoteMain();
    child.stdin.on("error", () => {});

    let stopped = false;
    const handle = {
      processId,
      timings,
      memoryTarget: { kind: "container", name },
      async invoke(method, callArgs = []) {
        if (stopped) throw new Error(`process ${processId} is stopped`);
        return await guest.invoke(method, callArgs);
      },
      async stop() {
        if (stopped) return;
        stopped = true;
        live.delete(handle);
        // Not execFileSync. On Linux the engine drains the container's stdout to this process before the
        // removal returns, so a blocked event loop here deadlocks with a guest that left bytes in the pipe.
        await new Promise((resolve) => execFile("docker", ["rm", "-f", name], resolve));
        await exited;
        kernel.unregister(processId);
        rmSync(codeDir, { recursive: true, force: true });
      },
    };
    live.add(handle);

    await Promise.race([
      ready,
      exited.then(() => {
        throw new Error(`guest ${name} exited before connecting, see ${processId}.log`);
      }),
    ]);
    timings.guestConnected = performance.now() - started;
    return handle;
  }

  return {
    name: "docker",
    info,
    spawn,
    shutdown: async () => {
      for (const handle of [...live]) await handle.stop();
    },
  };
}
