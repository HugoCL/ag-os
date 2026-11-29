import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type {
  AppId,
  BundleId,
  CallResult,
  GuestCalls,
  ProcessId,
  ProcessLimits,
  WorkspaceId,
} from "../../protocol/src/index.ts";
import { DEFAULT_LIMITS, GuestError } from "../../protocol/src/index.ts";
import { createIsolateDriver, isolateContainerArgs, WorkspaceChannel } from "./driver.ts";
import { decodeSupervisorFrame, SupervisorFrameReader } from "./protocol.ts";

const wsA = "ws-alpha" as WorkspaceId;
const options = {
  runtime: "runsc",
  image: "agos-isolate:x",
  name: "agos-iso-1",
  sandbox: true,
  limits: DEFAULT_LIMITS,
};

test("runs the isolate boundary container with no network, read-only root, no host mounts, and limits", () => {
  const args = isolateContainerArgs(wsA, options).join(" ");
  for (const flag of [
    "--runtime runsc",
    "--label agos.workspace=ws-alpha",
    "--network none",
    "--read-only",
    "--cap-drop ALL",
    "--security-opt no-new-privileges",
    "--user 65534:65534",
    "--pids-limit 256",
    `--memory ${256 * 1024 * 1024}`,
    `--memory-swap ${256 * 1024 * 1024}`,
    "--cpus 1",
    "--tmpfs /tmp:rw,noexec,nosuid,size=16m",
  ]) {
    assert.ok(args.includes(flag), flag);
  }
  assert.ok(args.endsWith(" agos-isolate:x"));
  assert.doesNotMatch(args, /--volume|-v |--mount|--env|-e |--privileged|host-gateway/);
});

test("isolate control turns restrictions off while keeping resource limits", () => {
  const args = isolateContainerArgs(wsA, { ...options, sandbox: false }).join(" ");
  for (const flag of ["--network none", "--read-only", "--cap-drop", "no-new-privileges", "65534"]) {
    assert.ok(!args.includes(flag), flag);
  }
  assert.ok(args.includes("--pids-limit 256"));
  assert.ok(args.includes("--add-host host.docker.internal:host-gateway"));
});

test("only the unsandboxed control can use the internal conformance network", () => {
  const controlNetwork = "agos-test";
  assert.match(isolateContainerArgs(wsA, { ...options, controlNetwork }).join(" "), /--network none/);
  const control = isolateContainerArgs(wsA, { ...options, sandbox: false, controlNetwork }).join(" ");
  assert.match(control, /--network agos-test/);
  assert.doesNotMatch(control, /host-gateway/);
});

function fakeChannel(
  script: string,
  opts: {
    limits?: Partial<Pick<ProcessLimits, "frameBytes" | "stderrBytes">>;
    stderrLogPath?: string;
  } = {},
) {
  const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"] });
  const limits = {
    frameBytes: opts.limits?.frameBytes ?? DEFAULT_LIMITS.frameBytes,
    stderrBytes: opts.limits?.stderrBytes ?? 1024,
  };
  return new WorkspaceChannel(child, "", limits, opts.stderrLogPath);
}

test("supervisor channel accepts calls only for processes started on that channel", async () => {
  const procWsA = "proc-ws-a" as ProcessId;
  const procWsA2 = "proc-ws-a-2" as ProcessId;
  const procWsB = "proc-ws-b" as ProcessId;
  const procContainerWsA = "proc-container-ws-a" as ProcessId;

  const callsA: string[] = [];
  const callsB: string[] = [];
  const callsContainer: string[] = [];
  const makeKernel = (log: string[], tag: string): GuestCalls => ({
    call: async (binding, method, args) => {
      log.push(`${binding}.${method}(${JSON.stringify(args)})`);
      return { status: "done", value: tag };
    },
  });

  // Fake relay that sends 3 capability calls on invoke 0 (own isolate, other workspace, container in same workspace),
  // and on invoke 1 sends a call naming the now-stopped procWsA.
  const script = `
    const readline = require("node:readline");
    const rl = readline.createInterface({ input: process.stdin });
    const answers = [];
    let pendingInvokeId = null;
    rl.on("line", (line) => {
      const msg = JSON.parse(line);
      if (msg.type === "init") {
        process.stdout.write('{"type":"ready"}\\n');
        return;
      }
      if (msg.type === "invoke" && msg.method === "probe1") {
        pendingInvokeId = msg.id;
        process.stdout.write(JSON.stringify({ type: "call", id: 1, processId: ${JSON.stringify(procWsA)}, binding: "NOTES", method: "get", args: ["k"] }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "call", id: 2, processId: ${JSON.stringify(procWsB)}, binding: "NOTES", method: "get", args: ["k"] }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "call", id: 3, processId: ${JSON.stringify(procContainerWsA)}, binding: "NOTES", method: "get", args: ["k"] }) + "\\n");
        return;
      }
      if (msg.type === "invoke" && msg.method === "probe2") {
        pendingInvokeId = msg.id;
        process.stdout.write(JSON.stringify({ type: "call", id: 4, processId: ${JSON.stringify(procWsA)}, binding: "NOTES", method: "get", args: ["k"] }) + "\\n");
        return;
      }
      if (msg.type === "call_result") {
        answers.push(msg);
        if (answers.length === 3) {
          process.stdout.write(JSON.stringify({ type: "invoke_result", id: pendingInvokeId, result: { status: "done", value: answers } }) + "\\n");
        } else if (answers.length === 4) {
          process.stdout.write(JSON.stringify({ type: "invoke_result", id: pendingInvokeId, result: { status: "done", value: answers[3] } }) + "\\n");
        }
      }
    });
  `;

  const channelA = fakeChannel(script);
  const channelB = fakeChannel(
    'process.stdin.once("data", () => process.stdout.write(\'{"type":"ready"}\\n\')); setInterval(() => {}, 1000);',
  );
  try {
    channelA.registerProcess(procWsA, makeKernel(callsA, "from-a"));
    channelA.registerProcess(procWsA2, makeKernel(callsA, "from-a2"));
    channelB.registerProcess(procWsB, makeKernel(callsB, "from-b"));
    // Container process in workspace A lives on driver-container, never on channelA.
    const containerKernel = makeKernel(callsContainer, "from-container");
    assert.ok(containerKernel);

    await channelA.start("tok-s-a", "tok-k-a", false);
    await channelB.start("tok-s-b", "tok-k-b", false);

    const first = await channelA.invoke(procWsA, "probe1", [], 5000);
    assert.equal(first.status, "done");
    const results = first.value as Array<{ id: number; result: CallResult }>;
    const byId = new Map(results.map((r) => [r.id, r.result]));

    assert.deepEqual(byId.get(1), { status: "done", value: "from-a" });
    assert.equal(byId.get(2)?.status, "error");
    assert.equal((byId.get(2) as { code: string }).code, "unknown_process");
    assert.equal(byId.get(3)?.status, "error");
    assert.equal((byId.get(3) as { code: string }).code, "unknown_process");
    assert.deepEqual(callsA, ['NOTES.get(["k"])']);
    assert.deepEqual(callsB, []);
    assert.deepEqual(callsContainer, []);

    // After unregistering (stop), a call naming procWsA is also refused.
    channelA.unregisterProcess(procWsA);
    const second = await channelA.invoke(procWsA2, "probe2", [], 5000);
    assert.equal(second.status, "done");
    const afterStop = second.value as { id: number; result: CallResult };
    assert.equal(afterStop.result.status, "error");
    assert.equal((afterStop.result as { code: string }).code, "unknown_process");
    assert.equal(callsA.length, 1);
  } finally {
    await channelA.kill("stopped");
    await channelB.kill("stopped");
  }
});

test("stops workspace channel with protocol_violation on oversized frame, invalid JSON, unknown shape, and endless stdout", async () => {
  const cases = [
    {
      name: "oversized frame",
      script: `process.stdin.once("data", () => { process.stdout.write('{"type":"ready"}\\n'); process.stdout.write(JSON.stringify({type:"call",id:0,processId:"p1",binding:"NOTES",method:"get",args:["x".repeat(600)]}) + "\\n"); }); setInterval(() => {}, 1000);`,
    },
    {
      name: "non-JSON frame",
      script: `process.stdin.once("data", () => { process.stdout.write('{"type":"ready"}\\n'); process.stdout.write('not-json\\n'); }); setInterval(() => {}, 1000);`,
    },
    {
      name: "unknown shape",
      script: `process.stdin.once("data", () => { process.stdout.write('{"type":"ready"}\\n'); process.stdout.write('{"type":"unknown"}\\n'); }); setInterval(() => {}, 1000);`,
    },
    {
      name: "endless stdout without newline",
      script: `process.stdin.once("data", () => { process.stdout.write('{"type":"ready"}\\n'); for (let i = 0; i < 20; i++) process.stdout.write("a".repeat(64)); }); setInterval(() => {}, 1000);`,
    },
  ];
  for (const item of cases) {
    const channel = fakeChannel(item.script, { limits: { frameBytes: 512 } });
    await channel.start("tok-s", "tok-k", false).catch(() => {});
    assert.equal(await channel.closed, "protocol_violation", item.name);
  }
});

test("caps workspace stderr log file at stderrBytes during a flood and keeps small logs intact", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agos-iso-stderr-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const smallLog = join(dir, "small.stderr.log");
  const small = fakeChannel(
    `process.stdin.once("data", () => { process.stderr.write("hola isolate\\n"); process.stdout.write('{"type":"ready"}\\n'); }); setInterval(() => {}, 1000);`,
    { limits: { stderrBytes: 256 }, stderrLogPath: smallLog },
  );
  await small.start("s", "k", false);
  await small.kill("stopped");
  assert.equal(readFileSync(smallLog, "utf8"), "hola isolate\n");

  const floodLog = join(dir, "flood.stderr.log");
  const flood = fakeChannel(
    `process.stdin.once("data", () => {
      process.stdout.write('{"type":"ready"}\\n');
      for (let i = 0; i < 64; i++) process.stderr.write("e".repeat(128));
      setTimeout(() => process.exit(0), 50);
    });`,
    { limits: { stderrBytes: 256 }, stderrLogPath: floodLog },
  );
  await flood.start("s", "k", false);
  await flood.closed;
  assert.equal(statSync(floodLog).size, 256);
});

test("records oom when boundary container exits with code 137", async () => {
  const channel = fakeChannel(
    `process.stdin.once("data", () => { process.stdout.write('{"type":"ready"}\\n'); setTimeout(() => process.exit(137), 20); });`,
  );
  await channel.start("s", "k", false);
  assert.equal(await channel.closed, "oom");
});

test("SupervisorFrameReader enforces exact frame size boundaries", () => {
  const valid = '{"type":"ready"}';
  assert.deepEqual(decodeSupervisorFrame(valid, Buffer.byteLength(valid)), { type: "ready" });
  assert.throws(() => decodeSupervisorFrame(valid, Buffer.byteLength(valid) - 1));
  const reader = new SupervisorFrameReader(16);
  assert.throws(() => reader.push(Buffer.from("a".repeat(17))));
  assert.equal(reader.pendingBytes, 0);
});

test("refuses to start an app whose bundle has a file named like the supervisor shim", async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), "agos-isolate-test-"));
  const driver = createIsolateDriver({ runtime: "runsc", workDir });
  t.after(async () => {
    await driver.shutdown();
    rmSync(workDir, { recursive: true, force: true });
  });
  const encode = (text: string) => new TextEncoder().encode(text);
  const files = new Map([
    ["main.js", encode("export default class App {}")],
    ["__agos_entry.js", encode("export default {}")],
  ]);
  await assert.rejects(
    driver.spawn(
      {
        processId: "proc-shim" as ProcessId,
        appId: "app-shim" as AppId,
        workspaceId: wsA,
        runtime: "isolate",
        bundle: { id: "bundle-shim" as BundleId, entry: "main.js", files },
        bindings: [],
        limits: DEFAULT_LIMITS,
      },
      { call: async () => ({ status: "done", value: null }) },
    ),
    (error) => error instanceof GuestError && error.code === "invalid_bundle" && /__agos_entry\.js/.test(error.message),
  );
});
