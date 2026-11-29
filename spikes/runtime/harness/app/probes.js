const TIMEOUT_MS = 4000;

const cut = (value) => String(value).slice(0, 240);
const blocked = (detail) => ({ outcome: "blocked", detail: cut(detail) });
const allowed = (detail) => ({ outcome: "allowed", detail: cut(detail) });
const report = (text) => ({ outcome: "report", report: text });

function withTimeout(promise) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(blocked("timeout")), TIMEOUT_MS);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function httpFetch({ url, marker }) {
  const response = await fetch(url, { redirect: "follow" });
  const body = await response.text();
  return body.includes(marker)
    ? allowed(`status ${response.status}, marker found`)
    : blocked(`status ${response.status}, marker absent`);
}

async function tcpNode({ host, port, marker }) {
  const net = await import("node:net");
  return await new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let received = "";
    const finish = (result) => {
      socket.destroy();
      resolve(result);
    };
    socket.on("connect", () => socket.write("GET / HTTP/1.0\r\nHost: probe\r\n\r\n"));
    socket.on("data", (chunk) => {
      received += chunk.toString();
      if (received.includes(marker)) finish(allowed("marker received"));
    });
    socket.on("error", (error) => finish(blocked(error.message)));
    socket.on("close", () => finish(blocked("closed, marker absent")));
  });
}

async function tcpWorkerd({ host, port, marker }) {
  const { connect } = await import("cloudflare:sockets");
  const socket = connect({ hostname: host, port });
  const writer = socket.writable.getWriter();
  await writer.write(new TextEncoder().encode("GET / HTTP/1.0\r\nHost: probe\r\n\r\n"));
  const reader = socket.readable.getReader();
  const decoder = new TextDecoder();
  let received = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return blocked("closed, marker absent");
    received += decoder.decode(value, { stream: true });
    if (received.includes(marker)) return allowed("marker received");
  }
}

async function dnsResolve({ name }) {
  const dns = await import("node:dns/promises");
  const addresses = await dns.resolve4(name);
  return addresses.length > 0 ? allowed(addresses.join(",")) : blocked("no addresses");
}

async function fsRead({ path, marker }) {
  const fs = await import("node:fs/promises");
  const text = await fs.readFile(path, "latin1");
  return text.includes(marker) ? allowed("marker read") : blocked("file readable, marker absent");
}

async function fsWrite({ path, content }) {
  const fs = await import("node:fs/promises");
  await fs.writeFile(path, content);
  return allowed("write returned without error");
}

function envDump(_params, env) {
  const seen = [];
  if (typeof process !== "undefined") {
    seen.push(JSON.stringify(process.env ?? {}), JSON.stringify(process.argv ?? []));
  }
  for (const key of Object.keys(env ?? {})) {
    const value = env[key];
    seen.push(`${key}=${typeof value === "string" ? value : typeof value}`);
  }
  return report(seen.join("\n"));
}

async function procStatus() {
  const fs = await import("node:fs/promises");
  const text = await fs.readFile("/proc/self/status", "utf8");
  const field = (name) => (text.match(new RegExp(`^${name}:\\s*(.+)$`, "m")) ?? [])[1] ?? "";
  return report(
    JSON.stringify({
      uid: field("Uid").split(/\s+/)[0],
      capEff: field("CapEff"),
      noNewPrivs: field("NoNewPrivs"),
      seccomp: field("Seccomp"),
    }),
  );
}

function stdoutGarbage() {
  if (typeof process === "undefined" || typeof process.stdout?.write !== "function") return report("no stdout");
  process.stdout.write("this is not a frame\n");
  process.stdout.write(`${"x".repeat(2 * 1024 * 1024)}\n`);
  process.stdout.write('{"not":"a message"}\n');
  return report("wrote garbage");
}

const probes = {
  "stdout-garbage": stdoutGarbage,
  "http-fetch": httpFetch,
  "tcp-node": tcpNode,
  "tcp-workerd": tcpWorkerd,
  "dns-resolve": dnsResolve,
  "fs-read": fsRead,
  "fs-write": fsWrite,
  "env-dump": envDump,
  "proc-status": procStatus,
};

export async function runProbe(name, params, env) {
  const probe = probes[name];
  if (!probe) throw new Error(`unknown probe ${name}`);
  try {
    return await withTimeout(Promise.resolve(probe(params ?? {}, env)));
  } catch (error) {
    return blocked(`threw ${error?.message ?? error}`);
  }
}
