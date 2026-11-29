// Throwaway. Runs the workerd driver of spikes/runtime inside a container that has the flags of the container driver.
import { execFile, execFileSync, spawn as spawnProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, createWriteStream, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { validateSpec } from "../runtime/drivers/validate-spec.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const spike = path.join(here, "../runtime");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const run = (args) => execFileSync("docker", args, { encoding: "utf8" }).trim();

// The switch. AGOS_VARIANT is a, b, a-gvisor, or b-gvisor.
export const variant = process.env.AGOS_VARIANT ?? "a";
const channel = variant[0];
const gvisor = variant.endsWith("-gvisor");
const experimental = process.env.AGOS_NO_EXPERIMENTAL ? [] : ["--experimental"];
export const MEMORY = process.env.AGOS_MEMORY ?? "1g";

const imageInputs = [
  ...["Dockerfile", "relay.mjs", "standin.mjs"].map((file) => path.join(here, file)),
  path.join(spike, "harness/app/probes.js"),
  path.join(spike, "node_modules/workerd/bin/workerd"),
];
// The tag is a hash of what goes into the image, so a changed relay or a new workerd gets a new image.
const imageHash = createHash("sha256");
for (const file of imageInputs) imageHash.update(readFileSync(file));
export const IMAGE = `agos-isolate-boundary:${imageHash.digest("hex").slice(0, 12)}`;
export function ensureImage() {
  try {
    return void execFileSync("docker", ["image", "inspect", IMAGE], { stdio: "ignore" });
  } catch {}
  const context = path.join(here, ".tmp/image");
  rmSync(context, { recursive: true, force: true });
  mkdirSync(context, { recursive: true });
  for (const file of imageInputs) copyFileSync(file, path.join(context, path.basename(file)));
  execFileSync("docker", ["build", "-q", "-t", IMAGE, context], { stdio: ["ignore", "ignore", "inherit"] });
}

// Variant B shares a socket directory, and a Unix socket only accepts a peer that may write to it. workerd creates
// its socket with mode 755, so the container runs as the user of the host process. Variant A keeps nobody.
const { uid, gid } = os.userInfo();
const user = channel === "b" ? `${uid}:${gid}` : "65534:65534";

// gVisor hides host Unix sockets in a bind mount unless runsc runs with --host-uds=all, in both directions:
// workerd cannot connect to the socket of the kernel, and the host cannot see the socket of workerd.
// `runsc-uds` is a second Docker runtime entry with that flag. Variant A does not need it.
const RUNSC = channel === "b" ? "runsc-uds" : "runsc";

// The flags of the container driver. `open` is the control: the same container with the sandbox off.
export const boundaryFlags = (open) => [
  // The control leaves gVisor too. Under runsc, --network host still gets the netstack of the sandbox and no route.
  // runc is named, so that a Docker whose default runtime is gVisor does not change what `a` and `b` measure.
  "--runtime", gvisor && !open ? RUNSC : "runc",
  ...(open
    ? ["--network", "host", ...(channel === "b" ? ["--user", user] : [])]
    : ["--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", user]),
  "--pids-limit", "256", "--memory", MEMORY, "--cpus", "1",
  "--tmpfs", "/tmp:rw,noexec,nosuid,size=16m",
];

function configText(kernelSocket, supervisorSocket) {
  const spikeConfig = readFileSync(path.join(spike, "drivers/workerd/index.mjs"), "utf8");
  const template = spikeConfig.slice(spikeConfig.indexOf("using Workerd"), spikeConfig.indexOf("`;\n}"));
  return template.replace("${kernelSocket}", kernelSocket).replace("${supervisorSocket}", supervisorSocket);
}

function unixRequest(socketPath, method, pathname, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, method, path: pathname }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString() }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

export const runStandin = (dockerArgs, probes) =>
  new Promise((resolve, reject) => {
    const child = execFile("docker", [...dockerArgs, "node", "/boundary/standin.mjs"], (error, stdout) =>
      error ? reject(error) : resolve(JSON.parse(stdout)),
    );
    child.stdin.end(JSON.stringify(probes));
  });

export async function createDriver({ kernel, workDir, control }) {
  ensureImage();
  mkdirSync(path.join(workDir, "cfg"), { recursive: true });
  const specs = new Map();
  const name = `agos-boundary-${randomBytes(4).toString("hex")}`;

  // What the supervisor may ask the kernel. Same two routes as the spike.
  async function kernelRoute(method, url, body) {
    try {
      if (method === "GET" && url.startsWith("/spec/")) {
        const spec = specs.get(url.slice("/spec/".length));
        return spec ? [200, spec] : [404, { error: "unknown process" }];
      }
      const call = JSON.parse(body);
      return [200, { result: await kernel.dispatch(call.processId, call.binding, call.method, call.args) }];
    } catch (error) {
      return [500, { error: String(error?.message ?? error) }];
    }
  }

  copyFileSync(path.join(here, "supervisor.js"), path.join(workDir, "cfg/supervisor.js"));
  const sockets = channel === "a" ? ["/tmp/k.sock", "/tmp/s.sock"] : ["/sock/k.sock", "/sock/s.sock"];
  writeFileSync(path.join(workDir, "cfg/config.capnp"), configText(...sockets));
  const base = ["run", "--rm", "--name", name, "--label", "agos-boundary=1", ...boundaryFlags(control),
    "--mount", `type=bind,src=${path.join(workDir, "cfg")},dst=/cfg,readonly`];
  const serve = ["serve", ...experimental, "/cfg/config.capnp"];

  let child;
  let supervisor;
  let closeListener = async () => {};
  let workerdExit;
  const exited = () => new Promise((resolve) => (child.exitCode !== null ? resolve() : child.once("exit", resolve)));
  const failIfGone = () => {
    if (child.exitCode !== null) throw new Error(`boundary exited, see ${path.join(workDir, "boundary.log")}`);
  };

  if (channel === "a") {
    child = spawnProcess("docker", [...base, "-i", IMAGE, "node", "/boundary/relay.mjs", ...serve], { stdio: ["pipe", "pipe", "pipe"] });
    child.stdin.on("error", () => {});
    const waiting = new Map();
    const gone = { status: 599, text: JSON.stringify({ error: "boundary exited" }) };
    let serial = 0;
    let markReady;
    const ready = new Promise((resolve) => (markReady = resolve));
    const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
    createInterface({ input: child.stdout }).on("line", async (line) => {
      const message = JSON.parse(line);
      if (message.ready) return markReady();
      if ("exited" in message) return void (workerdExit = message.exited);
      if ("kid" in message) {
        const [status, payload] = await kernelRoute(message.method, message.path, message.body);
        return send({ kid: message.kid, status, text: JSON.stringify(payload) });
      }
      waiting.get(message.id)?.(message);
      waiting.delete(message.id);
    });
    child.once("exit", () => {
      for (const resolve of waiting.values()) resolve(gone);
    });
    supervisor = (method, pathname, body) =>
      new Promise((resolve) => {
        if (child.exitCode !== null) return resolve(gone);
        const id = serial++;
        waiting.set(id, resolve);
        send({ id, method, path: pathname, body });
      });
    child.stderr.pipe(createWriteStream(path.join(workDir, "boundary.log")));
    await Promise.race([ready, exited().then(failIfGone)]);
  } else {
    const sockDir = path.join(workDir, "sock");
    mkdirSync(sockDir, { recursive: true });
    chmodSync(sockDir, 0o700);
    const listener = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", async () => {
        const [status, payload] = await kernelRoute(req.method, req.url, Buffer.concat(chunks).toString());
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      });
    });
    await new Promise((resolve) => listener.listen(path.join(sockDir, "k.sock"), resolve));
    closeListener = () => new Promise((resolve) => (listener.closeAllConnections(), listener.close(resolve)));
    child = spawnProcess("docker", [...base, "--mount", `type=bind,src=${sockDir},dst=/sock`, IMAGE, "/boundary/workerd", ...serve],
      { stdio: ["ignore", "ignore", "pipe"] });
    child.stderr.pipe(createWriteStream(path.join(workDir, "boundary.log")));
    supervisor = (method, pathname, body) => unixRequest(path.join(sockDir, "s.sock"), method, pathname, body);
    const deadline = performance.now() + 30_000;
    for (;;) {
      failIfGone();
      const up = await supervisor("GET", "/ping/x").then((r) => r.status === 200, (error) => error);
      if (up === true) break;
      if (performance.now() > deadline) throw new Error(`supervisor did not answer: ${up}`);
      await sleep(5);
    }
  }

  let counter = 0;
  async function spawn(spec) {
    validateSpec(spec);
    const started = performance.now();
    const processId = `${spec.appId}-${counter++}-${randomBytes(4).toString("hex")}`;
    kernel.register(processId, spec.grants);
    specs.set(processId, { files: spec.files, entry: spec.entry, bindings: Object.keys(spec.grants), control, limits: spec.limits });
    const loaded = await supervisor("POST", `/load/${processId}`, "{}");
    if (loaded.status !== 200) {
      kernel.unregister(processId);
      specs.delete(processId);
      throw new Error(`load failed: ${loaded.text}`);
    }
    let stopped = false;
    return {
      processId,
      timings: { isolateLoaded: performance.now() - started },
      memoryTarget: { kind: "boundary", name },
      async invoke(method, args = []) {
        if (stopped) throw new Error(`process ${processId} is stopped`);
        const response = await supervisor("POST", `/invoke/${processId}`, JSON.stringify({ method, args }));
        const body = JSON.parse(response.text);
        if (response.status !== 200) throw new Error(body.error);
        return body.result;
      },
      async stop() {
        stopped = true;
        kernel.unregister(processId);
        specs.delete(processId);
      },
    };
  }

  return {
    name: `boundary-${variant}`,
    container: name,
    info: { variant, image: run(["image", "inspect", "-f", "{{.Id}}", IMAGE]), engine: run(["version", "--format", "{{.Server.Version}}"]) },
    spawn,
    alive: () => child.exitCode === null,
    // How the boundary ended. Variant A also hears from its relay how workerd ended.
    exit: () => ({ dockerRun: child.exitCode, workerd: workerdExit }),
    introspect: async (processId) => JSON.parse((await supervisor("GET", `/introspect/${processId}`)).text).result,
    // Runs a plain process inside the boundary, next to workerd.
    standin: (probes) => runStandin(["exec", "-i", name], probes),
    shutdown: async () => {
      await new Promise((resolve) => execFile("docker", ["rm", "-f", name], resolve));
      await exited();
      await closeListener();
    },
  };
}
