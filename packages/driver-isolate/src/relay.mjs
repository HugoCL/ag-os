// Runs inside the second-boundary container as PID 1.
// Bridges newline-delimited JSON on stdin/stdout to workerd over authenticated local Unix sockets.
import { spawn } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import http from "node:http";
import { createInterface } from "node:readline";

// The container sets none of these. A test points them at a directory of its own.
const SUPERVISOR_SOCK = process.env.AGOS_SUPERVISOR_SOCK ?? "/tmp/s.sock";
const KERNEL_SOCK = process.env.AGOS_KERNEL_SOCK ?? "/tmp/k.sock";
const BOUNDARY_DIR = process.env.AGOS_BOUNDARY_DIR ?? "/boundary";
// A call that arrives after the relay answered its invocation is the call of a benign App, such as an un-awaited put whose
// body ends late. The relay refuses it with `no_invocation`, so the kernel never sees it.
//
// The ids are kept for each process, so an id that one process was answered never refuses a call of another process. The
// relay learns the process of a call only when its body ends, so a call is tied to the answer by time: each answered id
// records the number of the next call request, and stays while a request that started before the answer is still open.
// Past MAX_ANSWERED ids for a process, the oldest ids go, except those that a request still open could belong to. A
// request that stalls is closed by the HTTP server, which bounds how long an id stays.
//
// The map of a process starts with its first invoke and goes when the driver sends `forget`, which it does when the
// process stops. `forget` also closes the requests of that process to the supervisor that have not ended. Each of them
// ends with an `invoke_cancelled` frame instead of a result, so no answer arrives after that and the map is not made again. A call that names a forgotten process
// finds no ids, so the relay forwards it, and the driver refuses it with `unknown_process` because nothing is registered
// under that name any more. The relay does not decide in that case: the same driver check serves a process that never
// existed.
const MAX_ANSWERED = Number(process.env.AGOS_MAX_ANSWERED_PER_PROCESS ?? 4096);
/** processId -> (invocation -> number of the next call request when the invoke was answered), oldest first. */
const answered = new Map();
/** The call requests whose body has not ended, by number, oldest first. */
const openCalls = new Set();
let nextCall = 0;

function noteAnswered(processId, invocation) {
  const ids = answered.get(processId);
  if (!ids) return;
  ids.delete(invocation);
  ids.set(invocation, nextCall);
  while (ids.size > MAX_ANSWERED) {
    const [oldest, barrier] = ids.entries().next().value;
    const firstOpen = openCalls.values().next().value;
    if (firstOpen !== undefined && firstOpen < barrier) break;
    ids.delete(oldest);
  }
}

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const pendingCalls = new Map();
const specs = new Map();
let nextCallId = 0;
let supervisorToken = "";
let kernelToken = "";
let initialized = false;
let workerdExited = false;

function tokenMatches(actual, expected) {
  if (typeof actual !== "string" || !expected) return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}

/** processId -> (frame id -> the controller that cancels its request to the supervisor). The driver sends `forget` to cancel. */
const invokes = new Map();

/** `signal` closes the request, and the promise then settles with status 599, as for a supervisor that went away. */
function askSupervisor(method, pathname, body, signal) {
  return new Promise((resolve) => {
    const gone = () =>
      resolve({
        status: 599,
        text: JSON.stringify({ status: "error", code: "supervisor_unavailable", message: "Supervisor no disponible." }),
      });
    const req = http.request(
      {
        socketPath: SUPERVISOR_SOCK,
        method,
        path: pathname,
        headers: {
          "content-type": "application/json",
          "x-agos-token": supervisorToken,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 500, text: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", gone);
    if (signal) {
      // `req.destroy` alone leaves the promise open once the response has started, so the abort settles it too.
      const abort = () => {
        req.destroy();
        gone();
      };
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    }
    req.end(body);
  });
}

function startKernelSocket() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const callNumber = req.method === "POST" && req.url === "/call" ? nextCall++ : undefined;
      if (callNumber !== undefined) {
        openCalls.add(callNumber);
        // `close` covers a request that the HTTP server or the peer aborts. `end` runs after the handler below.
        req.on("close", () => openCalls.delete(callNumber));
        req.on("end", () => queueMicrotask(() => openCalls.delete(callNumber)));
      }
      if (!tokenMatches(req.headers["x-agos-token"], kernelToken)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "error", code: "unauthorized", message: "No autorizado." }));
        return;
      }
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const url = req.url ?? "";
        if (req.method === "GET" && url.startsWith("/spec/")) {
          const processId = url.slice("/spec/".length);
          const spec = specs.get(processId);
          if (!spec) {
            res.writeHead(404, { "content-type": "application/json" });
            res.end(JSON.stringify({ status: "error", code: "unknown_process", message: "Proceso desconocido." }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(spec));
          return;
        }
        if (req.method === "POST" && url === "/call") {
          try {
            const { processId, invocation, binding, method, args } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            if (answered.get(processId)?.has(invocation)) {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  status: "error",
                  code: "no_invocation",
                  message: "La llamada no pertenece a una invocación en curso.",
                }),
              );
              return;
            }
            const id = nextCallId++;
            pendingCalls.set(id, res);
            send({ type: "call", id, processId, invocation, binding, method, args });
          } catch {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ status: "error", code: "bad_request", message: "Solicitud no válida." }));
          }
          return;
        }
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "error", code: "not_found", message: "Ruta desconocida." }));
      });
    });
    server.listen(KERNEL_SOCK, resolve);
  });
}

async function handleInit(message) {
  supervisorToken = message.supervisorToken;
  kernelToken = message.kernelToken;
  const configPath = `${BOUNDARY_DIR}/${message.control ? "config-control.capnp" : "config.capnp"}`;
  await startKernelSocket();
  const workerd = spawn(`${BOUNDARY_DIR}/workerd`, ["serve", "--experimental", configPath], {
    env: {
      AGOS_SUPERVISOR_TOKEN: supervisorToken,
      AGOS_KERNEL_TOKEN: kernelToken,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  // Forward workerd stdout and stderr to relay stderr so workerd never corrupts the JSON-line stdout channel.
  let workerdOom = false;
  let stderrTail = "";
  const checkOom = (chunk) => {
    if (workerdOom) return;
    const text = stderrTail + chunk.toString("utf8");
    if (/out of memory|allocation failed|heap limit/i.test(text)) workerdOom = true;
    stderrTail = text.slice(-128);
  };
  workerd.stdout.on("data", checkOom);
  workerd.stderr.on("data", checkOom);
  workerd.stdout.pipe(process.stderr);
  workerd.stderr.pipe(process.stderr);
  workerd.on("exit", (code, signal) => {
    workerdExited = true;
    send({ type: "exited", code, signal });
    const oom = workerdOom || signal === "SIGKILL" || signal === "SIGABRT" || code === 137 || code === 134;
    process.exit(oom ? 137 : (code ?? 1));
  });
  for (;;) {
    const res = await askSupervisor("GET", "/ping");
    if (res.status === 200) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  send({ type: "ready" });
}

function parseResult(text) {
  try {
    return JSON.parse(text);
  } catch {
    return { status: "error", code: "app_error", message: "Respuesta no válida del supervisor." };
  }
}

createInterface({ input: process.stdin }).on("line", async (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    process.exit(2);
  }
  if (!initialized) {
    if (message.type !== "init" || !message.supervisorToken || !message.kernelToken) process.exit(2);
    initialized = true;
    await handleInit(message);
    return;
  }
  if (message.type === "call_result") {
    const res = pendingCalls.get(message.id);
    if (!res) return;
    pendingCalls.delete(message.id);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(message.result));
    return;
  }
  if (message.type === "ping") {
    const res = await askSupervisor("GET", "/ping");
    send({ type: "pong", id: message.id, ok: res.status === 200 });
    return;
  }
  if (message.type === "load") {
    specs.set(message.processId, message.spec);
    try {
      const res = await askSupervisor("POST", `/load/${encodeURIComponent(message.processId)}`, "{}");
      if (res.status === 599) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        if (workerdExited) return;
      }
      send({ type: "load_result", id: message.id, result: parseResult(res.text) });
    } finally {
      specs.delete(message.processId);
    }
    return;
  }
  if (message.type === "forget") {
    answered.delete(message.processId);
    // The process stopped, and nobody waits for its invokes. Each request to the supervisor that has not ended is closed,
    // and the driver is told, so it can stop keeping the id of the invoke.
    for (const controller of invokes.get(message.processId)?.values() ?? []) controller.abort();
    return;
  }
  if (message.type === "invoke") {
    if (!answered.has(message.processId)) answered.set(message.processId, new Map());
    const controller = new AbortController();
    if (!invokes.has(message.processId)) invokes.set(message.processId, new Map());
    invokes.get(message.processId).set(message.id, controller);
    const res = await askSupervisor(
      "POST",
      `/invoke/${encodeURIComponent(message.processId)}`,
      JSON.stringify({ invocation: message.invocation, method: message.method, args: message.args }),
      controller.signal,
    );
    const open = invokes.get(message.processId);
    open?.delete(message.id);
    if (open?.size === 0) invokes.delete(message.processId);
    // One frame ends each invoke, so the driver never waits for an id that the relay will not send. A cancelled invoke
    // is not an answer: its id is not kept, and the map of the process stays gone.
    if (controller.signal.aborted) {
      send({ type: "invoke_cancelled", id: message.id });
      return;
    }
    if (res.status === 599) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      if (workerdExited) return;
    }
    noteAnswered(message.processId, message.invocation);
    send({ type: "invoke_result", id: message.id, result: parseResult(res.text) });
  }
});

process.stdin.on("end", () => process.exit(0));
