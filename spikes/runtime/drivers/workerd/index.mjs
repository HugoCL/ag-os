import { execFileSync, spawn as spawnProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, createWriteStream, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateSpec } from "../validate-spec.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const workerdBin = path.join(here, "../../node_modules/workerd/bin/workerd");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function configText({ kernelSocket, supervisorSocket }) {
  return `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    ( name = "supervisor",
      worker = (
        modules = [(name = "supervisor.js", esModule = embed "supervisor.js")],
        compatibilityDate = "2026-06-01",
        compatibilityFlags = ["nodejs_compat"],
        bindings = [
          (name = "LOADER", workerLoader = (id = "apps")),
          (name = "KERNEL", service = "kernel"),
          (name = "NET", service = "open-network"),
        ],
        globalOutbound = "no-network",
      ) ),
    ( name = "kernel", external = (address = "unix:${kernelSocket}", http = ()) ),
    ( name = "no-network", network = (allow = []) ),
    ( name = "open-network", network = (allow = ["public", "private", "local"], tlsOptions = (trustBrowserCas = true)) ),
  ],
  sockets = [
    ( name = "supervisor", address = "unix:${supervisorSocket}", http = (), service = "supervisor" ),
  ],
);
`;
}

function request(socketPath, method, pathname, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, method, path: pathname, headers: { "content-type": "application/json" } }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString() }));
    });
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function waitForSocket(socketPath, child) {
  for (let i = 0; i < 200; i++) {
    if (child.exitCode !== null) throw new Error(`workerd exited with ${child.exitCode}`);
    const ok = await new Promise((resolve) => {
      const socket = net.connect(socketPath);
      socket.on("connect", () => (socket.destroy(), resolve(true)));
      socket.on("error", () => resolve(false));
    });
    if (ok) return;
    await sleep(25);
  }
  throw new Error("workerd did not start listening");
}

export async function createDriver({ kernel, workDir, control }) {
  mkdirSync(workDir, { recursive: true });
  const socketDir = mkdtempSync("/tmp/agos-w-");
  const kernelSocket = path.join(socketDir, "k.sock");
  const supervisorSocket = path.join(socketDir, "s.sock");
  const specs = new Map();

  const listener = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", async () => {
      const reply = (status, payload) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      try {
        if (req.method === "GET" && req.url.startsWith("/spec/")) {
          const spec = specs.get(req.url.slice("/spec/".length));
          return spec ? reply(200, spec) : reply(404, { error: "unknown process" });
        }
        const { processId, binding, method, args } = JSON.parse(Buffer.concat(chunks).toString());
        reply(200, { result: await kernel.dispatch(processId, binding, method, args) });
      } catch (error) {
        reply(500, { error: String(error?.message ?? error) });
      }
    });
  });
  await new Promise((resolve) => listener.listen(kernelSocket, resolve));

  copyFileSync(path.join(here, "supervisor.js"), path.join(workDir, "supervisor.js"));
  writeFileSync(path.join(workDir, "config.capnp"), configText({ kernelSocket, supervisorSocket }));
  const child = spawnProcess(workerdBin, ["serve", "--experimental", path.join(workDir, "config.capnp")], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  child.stderr.pipe(createWriteStream(path.join(workDir, "workerd.log")));
  const live = new Set();
  let counter = 0;

  const shutdown = async () => {
    live.clear();
    child.kill("SIGKILL");
    await new Promise((resolve) => (child.exitCode !== null ? resolve() : child.once("exit", resolve)));
    await new Promise((resolve) => listener.close(resolve));
    rmSync(socketDir, { recursive: true, force: true });
  };

  try {
    await waitForSocket(supervisorSocket, child);
    await request(supervisorSocket, "GET", "/ping/x");
  } catch (error) {
    await shutdown();
    throw error;
  }

  async function spawn(spec) {
    validateSpec(spec);
    const started = performance.now();
    const processId = `${spec.appId}-${counter++}-${randomBytes(4).toString("hex")}`;
    kernel.register(processId, spec.grants);
    specs.set(processId, { files: spec.files, entry: spec.entry, bindings: Object.keys(spec.grants), control });
    const loaded = await request(supervisorSocket, "POST", `/load/${processId}`, {});
    if (loaded.status !== 200) {
      kernel.unregister(processId);
      specs.delete(processId);
      throw new Error(`load failed: ${loaded.text}`);
    }
    const timings = { isolateLoaded: performance.now() - started };

    let stopped = false;
    const handle = {
      processId,
      timings,
      memoryTarget: { kind: "pid", pid: child.pid },
      async invoke(method, args = []) {
        if (stopped) throw new Error(`process ${processId} is stopped`);
        const response = await request(supervisorSocket, "POST", `/invoke/${processId}`, { method, args });
        const body = JSON.parse(response.text);
        if (response.status !== 200) throw new Error(body.error);
        return body.result;
      },
      async stop() {
        if (stopped) return;
        stopped = true;
        live.delete(handle);
        kernel.unregister(processId);
        specs.delete(processId);
      },
    };
    live.add(handle);
    return handle;
  }

  return {
    name: "workerd",
    info: { binary: execFileSync(workerdBin, ["--version"], { encoding: "utf8" }).trim() },
    spawn,
    shutdown: async () => {
      for (const handle of [...live]) await handle.stop();
      await shutdown();
    },
  };
}
