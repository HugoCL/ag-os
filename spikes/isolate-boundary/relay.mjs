// Variant A, inside the container. Carries HTTP between workerd and the kernel over stdin and stdout.
// One JSON object per line. { id, method, path, body } asks the supervisor, { kid, ... } asks the kernel.
import { spawn } from "node:child_process";
import http from "node:http";
import { createInterface } from "node:readline";

const SUPERVISOR = "/tmp/s.sock";
const KERNEL = "/tmp/k.sock";
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const pending = new Map();
let serial = 0;

function ask(socketPath, { method, path, body }) {
  return new Promise((resolve) => {
    const req = http.request({ socketPath, method, path }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString() }));
    });
    req.on("error", (error) => resolve({ status: 599, text: JSON.stringify({ error: String(error.message) }) }));
    req.end(body);
  });
}

http
  .createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const kid = serial++;
      pending.set(kid, res);
      send({ kid, method: req.method, path: req.url, body: Buffer.concat(chunks).toString() });
    });
  })
  .listen(KERNEL);

createInterface({ input: process.stdin }).on("line", async (line) => {
  const message = JSON.parse(line);
  if ("kid" in message) {
    const res = pending.get(message.kid);
    pending.delete(message.kid);
    res.writeHead(message.status, { "content-type": "application/json" });
    return res.end(message.text);
  }
  send({ id: message.id, ...(await ask(SUPERVISOR, message)) });
});

const workerd = spawn("/boundary/workerd", process.argv.slice(2), { stdio: ["ignore", "inherit", "inherit"] });
workerd.on("exit", (code, signal) => {
  send({ exited: code ?? signal });
  process.exit(1);
});
for (;;) {
  if ((await ask(SUPERVISOR, { method: "GET", path: "/ping/x" })).status === 200) break;
  await new Promise((resolve) => setTimeout(resolve, 5));
}
send({ ready: true });
