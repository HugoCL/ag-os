import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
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
import { DEFAULT_LIMITS, DriverInterrupted, GuestError } from "../../protocol/src/index.ts";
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
    call: async (_invocation, binding, method, args) => {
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
        process.stdout.write(JSON.stringify({ type: "call", id: 1, processId: ${JSON.stringify(procWsA)}, invocation: "inv", binding: "NOTES", method: "get", args: ["k"] }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "call", id: 2, processId: ${JSON.stringify(procWsB)}, invocation: "inv", binding: "NOTES", method: "get", args: ["k"] }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "call", id: 3, processId: ${JSON.stringify(procContainerWsA)}, invocation: "inv", binding: "NOTES", method: "get", args: ["k"] }) + "\\n");
        return;
      }
      if (msg.type === "invoke" && msg.method === "probe2") {
        pendingInvokeId = msg.id;
        process.stdout.write(JSON.stringify({ type: "call", id: 4, processId: ${JSON.stringify(procWsA)}, invocation: "inv", binding: "NOTES", method: "get", args: ["k"] }) + "\\n");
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

    const first = await channelA.invoke(procWsA, "inv-1", "probe1", [], 5000, () => {});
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
    const second = await channelA.invoke(procWsA2, "inv-2", "probe2", [], 5000, () => {});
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
      script: `process.stdin.once("data", () => { process.stdout.write('{"type":"ready"}\\n'); process.stdout.write(JSON.stringify({type:"call",id:0,processId:"p1",invocation:"inv",binding:"NOTES",method:"get",args:["x".repeat(600)]}) + "\\n"); }); setInterval(() => {}, 1000);`,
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

const RELAY = new URL("./relay.mjs", import.meta.url).pathname;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls until `done` holds, so a test never waits for a fixed time that a slow host could overrun. */
async function until(done: () => boolean, what: string, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

/**
 * The real relay and the real WorkspaceChannel, joined by a fake supervisor in place of workerd. The fake plays the
 * supervisor worker of an App: it answers `invoke` by making `call` requests to the kernel socket of the relay, the way
 * `Capability.call` does.
 */
async function relayFixture(t: { after(fn: () => void | Promise<void>): void }, relayEnv: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agos-relay-"));
  mkdirSync(join(dir, "boundary"));
  const workerd = join(dir, "boundary", "workerd");
  // The relay starts workerd with no PATH, so the stand-in names node by its path.
  writeFileSync(workerd, `#!${process.execPath}\nsetInterval(() => {}, 1000);\n`);
  chmodSync(workerd, 0o755);
  const supervisorSock = join(dir, "s.sock");
  const kernelSock = join(dir, "k.sock");
  const kernelToken = "kernel-token";

  /** One `POST /call` to the kernel socket of the relay. `finish` ends its body, so the test controls when. */
  const callRequest = (invocation: string, processId: string) => {
    const body = JSON.stringify({ processId, invocation, binding: "NOTES", method: "put", args: ["k", "v"] });
    let finish!: () => void;
    const answer = new Promise<unknown>((resolve) => {
      const request = http.request(
        {
          socketPath: kernelSock,
          method: "POST",
          path: "/call",
          headers: { "x-agos-token": kernelToken, "content-type": "application/json" },
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () => resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
        },
      );
      request.write(body.slice(0, 10));
      finish = () => request.end(body.slice(10));
    });
    return { answer, finish };
  };

  const lateAnswers: unknown[] = [];
  /** The `hang` requests that the supervisor started and the ones that the relay closed before they got an answer. */
  const hung = { started: 0, closed: 0 };
  /** `gated` invokes answer when the test calls `release`. */
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  /** The puts of method `delayed`, each with a body that stays open until the test ends it. */
  const delayed = new Map<string, ReturnType<typeof callRequest>>();
  const supervisor = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", async () => {
      const [, action, processId] = (request.url ?? "").split("/");
      if (action === "ping") return void response.end('{"ok":true}');
      const { invocation, method, args } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const reply = (value: unknown) => response.end(JSON.stringify({ status: "done", value }));
      if (method === "awaited") {
        const put = callRequest(invocation, processId as string);
        put.finish();
        return reply(await put.answer);
      }
      if (method === "forged") {
        const put = callRequest("never-invoked", processId as string);
        put.finish();
        return reply(await put.answer);
      }
      if (method === "delayed") {
        // The App returns while the body of its put is still open. The pause lets the relay see the request start.
        const put = callRequest(invocation, processId as string);
        delayed.set(invocation, put);
        await sleep(100);
        return reply("returned");
      }
      if (method === "noop") return reply("done");
      if (method === "hang") {
        // An App that never returns. The request ends only when the relay gives up on it.
        hung.started++;
        response.on("close", () => hung.closed++);
        return;
      }
      if (method === "gated") {
        await gate;
        return reply("late");
      }
      if (method === "call-with") {
        // This App names an id that its own invoke did not get.
        const put = callRequest(args[0], processId as string);
        put.finish();
        return reply(await put.answer);
      }
      if (method === "call-as") {
        // This App names a process other than its own, and an id of that process.
        const put = callRequest(args[1], args[0]);
        put.finish();
        return reply(await put.answer);
      }
      if (method === "unawaited") {
        // The body of the request has not ended when the App returns: an un-awaited `put`.
        const put = callRequest(invocation, processId as string);
        reply("returned");
        await sleep(100);
        put.finish();
        lateAnswers.push(await put.answer);
        return;
      }
      reply("unknown method");
    });
  });
  await new Promise<void>((resolve) => supervisor.listen(supervisorSock, resolve));

  const child = spawn(process.execPath, [RELAY], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      AGOS_SUPERVISOR_SOCK: supervisorSock,
      AGOS_KERNEL_SOCK: kernelSock,
      AGOS_BOUNDARY_DIR: join(dir, "boundary"),
      ...relayEnv,
    },
  });
  const channel = new WorkspaceChannel(
    child,
    "",
    { frameBytes: DEFAULT_LIMITS.frameBytes, stderrBytes: 1024 },
    undefined,
  );
  t.after(async () => {
    await channel.kill("stopped");
    await new Promise((resolve) => supervisor.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  await channel.start("supervisor-token", kernelToken, false);
  const kernelCalls: string[] = [];
  const kernel: GuestCalls = {
    call: async (invocation, binding, method, args) => {
      kernelCalls.push(`${invocation} ${binding}.${method}(${JSON.stringify(args)})`);
      return { status: "done", value: "stored" };
    },
  };
  channel.registerProcess("proc-relay" as ProcessId, kernel);
  const otherCalls: string[] = [];
  channel.registerProcess("proc-other" as ProcessId, {
    call: async (invocation, binding, method, args) => {
      otherCalls.push(`${invocation} ${binding}.${method}(${JSON.stringify(args)})`);
      return { status: "done", value: "stored by the other process" };
    },
  });
  return {
    channel,
    kernelCalls,
    otherCalls,
    lateAnswers,
    hung,
    delayed,
    release,
    kernel,
    processId: "proc-relay" as ProcessId,
    otherId: "proc-other" as ProcessId,
  };
}

test("the relay carries the invocation id of each call to the kernel (control: an awaited put succeeds)", async (t) => {
  const { channel, kernelCalls, processId } = await relayFixture(t);
  const result = await channel.invoke(processId, "inv-awaited", "awaited", [], 5000, () => {});
  assert.deepEqual(result, { status: "done", value: { status: "done", value: "stored" } });
  assert.deepEqual(kernelCalls, ['inv-awaited NOTES.put(["k","v"])']);
});

test("the relay answers no_invocation to a put that ends after its invoke_result and never forwards it", async (t) => {
  const { channel, kernelCalls, lateAnswers, processId } = await relayFixture(t);
  assert.deepEqual(await channel.invoke(processId, "inv-unawaited", "unawaited", [], 5000, () => {}), {
    status: "done",
    value: "returned",
  });
  for (let waited = 0; lateAnswers.length === 0 && waited < 3000; waited += 25) await sleep(25);
  assert.equal(lateAnswers.length, 1, "the late put got an answer");
  assert.equal((lateAnswers[0] as { status: string; code: string }).status, "error");
  assert.equal((lateAnswers[0] as { status: string; code: string }).code, "no_invocation");
  assert.deepEqual(kernelCalls, [], "the kernel never saw it");
});

test("the relay forwards a call that names an id it never saw, so the kernel can stop the process", async (t) => {
  const { channel, kernelCalls, processId } = await relayFixture(t);
  assert.deepEqual(await channel.invoke(processId, "inv-live", "forged", [], 5000, () => {}), {
    status: "done",
    value: { status: "done", value: "stored" },
  });
  assert.deepEqual(kernelCalls, ['never-invoked NOTES.put(["k","v"])']);
});

const none = () => {};

test("the relay still answers no_invocation to a delayed put after many other invocations ended (control: an id never invoked is forwarded)", async (t) => {
  const { channel, kernelCalls, delayed, processId } = await relayFixture(t, { AGOS_MAX_ANSWERED_PER_PROCESS: "2" });
  assert.deepEqual(await channel.invoke(processId, "inv-delayed", "delayed", [], 5000, none), {
    status: "done",
    value: "returned",
  });
  // Eviction pressure: ten more invocations of the same process, five times the cap.
  for (let n = 0; n < 10; n++) await channel.invoke(processId, `inv-noop-${n}`, "noop", [], 5000, none);
  const put = delayed.get("inv-delayed");
  assert.ok(put, "the put of the delayed invoke started");
  put.finish();
  const answer = (await put.answer) as { status: string; code: string };
  assert.deepEqual([answer.status, answer.code], ["error", "no_invocation"]);
  assert.deepEqual(kernelCalls, [], "the kernel never saw the benign late call");

  assert.deepEqual(await channel.invoke(processId, "inv-live", "forged", [], 5000, none), {
    status: "done",
    value: { status: "done", value: "stored" },
  });
  assert.deepEqual(
    kernelCalls,
    ['never-invoked NOTES.put(["k","v"])'],
    "control: a forged id still reaches the kernel",
  );
});

test("an id that the relay answered on one process does not affect another process (control: the same process is refused)", async (t) => {
  const { channel, kernelCalls, otherCalls, processId, otherId } = await relayFixture(t);
  await channel.invoke(processId, "inv-a1", "noop", [], 5000, none);
  assert.deepEqual(await channel.invoke(otherId, "inv-b1", "call-with", ["inv-a1"], 5000, none), {
    status: "done",
    value: { status: "done", value: "stored by the other process" },
  });
  assert.deepEqual(
    otherCalls,
    ['inv-a1 NOTES.put(["k","v"])'],
    "the other process's kernel decides what its call means",
  );
  assert.deepEqual(kernelCalls, []);

  const same = await channel.invoke(processId, "inv-a2", "call-with", ["inv-a1"], 5000, none);
  assert.deepEqual(same, {
    status: "done",
    value: { status: "error", code: "no_invocation", message: "La llamada no pertenece a una invocación en curso." },
  });
  assert.deepEqual(kernelCalls, [], "control: the process that was answered is refused");
});

test("the relay forgets the answered ids of an unregistered process, and the cancelled invoke does not bring them back (control: a live process refuses its id)", async (t) => {
  const { channel, kernelCalls, kernel, release, processId, otherId } = await relayFixture(t);
  const refused = {
    status: "done",
    value: { status: "error", code: "no_invocation", message: "La llamada no pertenece a una invocación en curso." },
  };
  await channel.invoke(processId, "inv-a1", "noop", [], 5000, none);
  assert.deepEqual(
    await channel.invoke(processId, "inv-a2", "call-with", ["inv-a1"], 5000, none),
    refused,
    "control: before the stop the answered id is refused",
  );

  // An invoke is still running at the supervisor when the process stops. Its result reaches the relay afterwards.
  const running = channel.invoke(processId, "inv-gated", "gated", [], 5000, none);
  const stopped = assert.rejects(running, (error) => error instanceof DriverInterrupted);
  await sleep(50);
  channel.unregisterProcess(processId);
  await stopped;

  // Nobody is registered under the id now, so the driver refuses a call that names it. The relay does not decide.
  assert.deepEqual(
    await channel.invoke(otherId, "inv-c1", "call-as", [processId, "inv-a1"], 5000, none),
    {
      status: "done",
      value: { status: "error", code: "unknown_process", message: "Proceso no disponible." },
    },
    "a call for the forgotten process reaches the driver, which refuses it",
  );
  // The relay drops the request of the stopped invoke and tells the channel. It handled that invoke before this wait ends,
  // so a result that remembered the id would already have done so. Releasing the gate afterwards changes nothing.
  await until(() => channel.abandonedCount === 0, "the relay to cancel the stopped invoke");
  release();

  // The id is registered again, as a new kernel under the same name would be. Neither the id of the earlier invoke nor
  // the id of the cancelled one is remembered, so both calls reach it.
  channel.registerProcess(processId, kernel);
  for (const id of ["inv-a1", "inv-gated"]) {
    assert.deepEqual(await channel.invoke(processId, `inv-b-${id}`, "call-with", [id], 5000, none), {
      status: "done",
      value: { status: "done", value: "stored" },
    });
  }
  assert.deepEqual(kernelCalls, ['inv-a1 NOTES.put(["k","v"])', 'inv-gated NOTES.put(["k","v"])']);
});

test("stopping a process cancels its invoke at the supervisor, and the channel stops waiting for it (control: a live process still completes)", async (t) => {
  const { channel, hung, kernel, processId, otherId } = await relayFixture(t);
  const running = channel.invoke(processId, "inv-hang", "hang", [], 5000, none);
  const stopped = assert.rejects(running, (error) => error instanceof DriverInterrupted);
  await until(() => hung.started === 1, "the supervisor to start the request");
  channel.unregisterProcess(processId);
  await stopped;
  assert.equal(channel.abandonedCount, 1, "the stop settled the invoke and waits for the relay");

  await until(() => channel.abandonedCount === 0, "the relay to cancel the request");
  assert.equal(hung.closed, 1, "the relay closed the request that never finished");
  assert.ok(channel.alive, "the cancel did not stop the channel");

  // Control: a process that was not stopped keeps its invoke, even while the stopped process is cancelled.
  channel.registerProcess(processId, kernel);
  assert.deepEqual(await channel.invoke(otherId, "inv-live", "noop", [], 5000, none), {
    status: "done",
    value: "done",
  });
  assert.deepEqual(await channel.invoke(processId, "inv-again", "noop", [], 5000, none), {
    status: "done",
    value: "done",
  });
});

test("many stops of a process whose invoke never finishes leave nothing behind", async (t) => {
  const { channel, hung, kernel, processId } = await relayFixture(t);
  const cycles = 25;
  let most = 0;
  for (let cycle = 0; cycle < cycles; cycle++) {
    channel.registerProcess(processId, kernel);
    const running = channel.invoke(processId, `inv-hang-${cycle}`, "hang", [], 5000, none);
    const stopped = assert.rejects(running, (error) => error instanceof DriverInterrupted);
    await until(() => hung.started === cycle + 1, "the supervisor to start the request");
    channel.unregisterProcess(processId);
    await stopped;
    most = Math.max(most, channel.abandonedCount);
  }
  await until(() => channel.abandonedCount === 0, "the relay to cancel every request");
  assert.equal(hung.closed, cycles);
  assert.ok(most <= cycles, "the count never exceeds the stops");
  assert.ok(channel.alive);
});

test("a late result for a stopped invoke is ignored, and a restart of the channel forgets the ids it still waited for", async (t) => {
  // A relay that answers `invoke` after the delay in its method, and never cancels. An older relay would behave so.
  const script = `
    process.stdin.on("data", (chunk) => {
      for (const line of chunk.toString().split("\\n").filter(Boolean)) {
        const frame = JSON.parse(line);
        if (frame.type === "init") process.stdout.write('{"type":"ready"}\\n');
        if (frame.type === "invoke") {
          const [kind, ms] = frame.method.split("-");
          if (kind === "after") {
            setTimeout(() => process.stdout.write(JSON.stringify({ type: "invoke_result", id: frame.id, result: { status: "done", value: frame.method } }) + "\\n"), Number(ms));
          }
        }
      }
    });
    setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"] });
  const channel = new WorkspaceChannel(
    child,
    "",
    { frameBytes: DEFAULT_LIMITS.frameBytes, stderrBytes: 1024 },
    undefined,
  );
  t.after(() => channel.kill("stopped"));
  await channel.start("supervisor-token", "kernel-token", false);
  const kernel: GuestCalls = { call: async () => ({ status: "done", value: null }) };
  const stoppedId = "proc-stopped" as ProcessId;
  const liveId = "proc-live" as ProcessId;
  channel.registerProcess(stoppedId, kernel);
  channel.registerProcess(liveId, kernel);

  const rejected = assert.rejects(
    channel.invoke(stoppedId, "inv-stopped", "after-500", [], 5000, none),
    (error) => error instanceof DriverInterrupted,
  );
  const live = channel.invoke(liveId, "inv-live", "after-800", [], 5000, none);
  await sleep(20);
  channel.unregisterProcess(stoppedId);
  await rejected;
  assert.equal(channel.abandonedCount, 1);
  await until(() => channel.abandonedCount === 0, "the late result to be ignored");
  assert.ok(channel.alive, "a late result of a stopped invoke does not stop the channel");
  assert.deepEqual(await live, { status: "done", value: "after-800" }, "control: the live invoke completes");

  // The relay never answers this one. A restart of the channel ends the wait.
  const silent = assert.rejects(
    channel.invoke(liveId, "inv-silent", "never", [], 5000, none),
    (error) => error instanceof DriverInterrupted,
  );
  channel.unregisterProcess(liveId);
  await silent;
  assert.equal(channel.abandonedCount, 1);
  await channel.kill("stopped");
  await channel.closed;
  assert.equal(channel.abandonedCount, 0, "a channel that closed does not keep the ids");
});

/** A WorkspaceChannel over a node child that plays the relay, and answers each `invoke` with `frames` in one write. */
async function channelWith(t: { after(fn: () => void | Promise<void>): void }, order: "result-first" | "call-first") {
  const script = `
    process.stdin.on("data", (chunk) => {
      for (const line of chunk.toString().split("\\n").filter(Boolean)) {
        const frame = JSON.parse(line);
        if (frame.type === "init") process.stdout.write('{"type":"ready"}\\n');
        if (frame.type === "invoke") {
          const result = JSON.stringify({ type: "invoke_result", id: frame.id, result: { status: "done", value: "result" } });
          const call = JSON.stringify({ type: "call", id: 3, processId: frame.processId, invocation: frame.invocation, binding: "NOTES", method: "get", args: ["k"] });
          process.stdout.write(${order === "result-first" ? "[result, call]" : "[call, result]"}.join("\\n") + "\\n");
        }
      }
    });
    setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"] });
  const channel = new WorkspaceChannel(
    child,
    "",
    { frameBytes: DEFAULT_LIMITS.frameBytes, stderrBytes: 1024 },
    undefined,
  );
  t.after(() => channel.kill("stopped"));
  await channel.start("supervisor-token", "kernel-token", false);
  const events: string[] = [];
  channel.registerProcess("proc-chunk" as ProcessId, {
    call: async (invocation) => {
      events.push(`call:${invocation}`);
      return { status: "done", value: null };
    },
  });
  return { channel, events };
}

test("the channel tells the kernel that an invoke ended before it handles a call frame that follows the result", async (t) => {
  const { channel, events } = await channelWith(t, "result-first");
  const result = await channel.invoke(
    "proc-chunk" as ProcessId,
    "inv-same",
    "go",
    [],
    5000,
    () => void events.push("ended"),
  );
  assert.deepEqual(result, { status: "done", value: "result" });
  assert.deepEqual(
    events,
    ["ended", "call:inv-same"],
    "admission closed before the later call frame reached the kernel",
  );
});

test("a call frame that precedes the result in the same chunk reaches the kernel first (control)", async (t) => {
  const { channel, events } = await channelWith(t, "call-first");
  await channel.invoke("proc-chunk" as ProcessId, "inv-same", "go", [], 5000, () => void events.push("ended"));
  assert.deepEqual(events, ["call:inv-same", "ended"]);
});

/**
 * A driver over a fake `docker` on PATH. `docker run` starts a node script that plays the relay: it answers `load`, `ping`
 * and `invoke` as the method of the invoke says, and logs each `docker run` so a test can count the container starts.
 */
async function fakeDockerDriver(t: { after(fn: () => void | Promise<void>): void }) {
  const dir = mkdtempSync(join(tmpdir(), "agos-fake-docker-"));
  const log = join(dir, "runs.log");
  writeFileSync(log, "");
  const relay = join(dir, "relay.cjs");
  writeFileSync(
    relay,
    `
    const readline = require("node:readline");
    const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
    readline.createInterface({ input: process.stdin }).on("line", (line) => {
      const frame = JSON.parse(line);
      if (frame.type === "init") send({ type: "ready" });
      if (frame.type === "ping") send({ type: "pong", id: frame.id, ok: true });
      if (frame.type === "load") send({ type: "load_result", id: frame.id, result: { status: "done", value: null } });
      if (frame.type === "invoke") {
        // "after-<ms>" answers after that many milliseconds; "never" does not answer.
        const [kind, ms] = frame.method.split("-");
        if (kind === "after") {
          setTimeout(() => send({ type: "invoke_result", id: frame.id, result: { status: "done", value: frame.method } }), Number(ms));
        }
      }
    });
    setInterval(() => {}, 1000);`,
  );
  const docker = join(dir, "docker");
  writeFileSync(
    docker,
    `#!/bin/sh
case "$1" in
  run) echo run >> ${JSON.stringify(log)}; exec ${JSON.stringify(process.execPath)} ${JSON.stringify(relay)} ;;
  *) exit 0 ;;
esac
`,
  );
  chmodSync(docker, 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  const driver = createIsolateDriver({ runtime: "runsc", workDir: dir });
  t.after(async () => {
    process.env.PATH = path;
    await driver.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  const specOf = (name: string, invokeMs: number) => ({
    processId: `proc-${name}` as ProcessId,
    appId: `app-${name}` as AppId,
    workspaceId: wsA,
    runtime: "isolate" as const,
    bundle: {
      id: `bundle-${name}` as BundleId,
      entry: "main.js",
      files: new Map([["main.js", new TextEncoder().encode("export default class App {}")]]),
    },
    bindings: [],
    limits: { ...DEFAULT_LIMITS, invokeMs },
  });
  const kernel: GuestCalls = { call: async () => ({ status: "done", value: null }) };
  const runs = () => readFileSync(log, "utf8").split("\n").filter(Boolean).length;
  return { driver, specOf, kernel, runs };
}

test("a stopped process settles its pending invoke, so its timeout never restarts the workspace (control: a live one does)", async (t) => {
  const { driver, specOf, kernel, runs } = await fakeDockerDriver(t);
  const stopped = await driver.spawn(specOf("stopped", 300), kernel);
  const sibling = await driver.spawn(specOf("sibling", 5000), kernel);
  assert.equal(runs(), 1);

  const ended: string[] = [];
  const pending = stopped.invoke("inv-stopped", "after-500", [], () => ended.push("stopped"));
  const rejected = assert.rejects(
    pending,
    (error) => error instanceof DriverInterrupted,
    "an invoke that already started is an interruption, not a guest failure",
  );
  const live = sibling.invoke("inv-sibling", "after-900", [], () => ended.push("sibling"));
  await sleep(50);
  await stopped.stop();
  await rejected;
  await assert.rejects(
    stopped.invoke("inv-after", "after-0", [], none),
    (error) => error instanceof GuestError && !(error instanceof DriverInterrupted) && error.code === "process_stopped",
    "control: a call that never started is not an interruption",
  );
  assert.deepEqual(ended, ["stopped"], "its admission closed once");

  // Past the timeout of the stopped invoke, and past the late result that the relay sends for it.
  assert.deepEqual(await live, "after-900", "the sibling invoke was not interrupted");
  assert.deepEqual(ended, ["stopped", "sibling"]);
  assert.equal(runs(), 1, "the workspace was not restarted");
  assert.deepEqual(await sibling.invoke("inv-sibling-2", "after-0", [], none), "after-0", "the channel still works");

  // Control: the timeout of a process that is still alive stops it and restarts the workspace, as before.
  const doomed = await driver.spawn(specOf("doomed", 300), kernel);
  await assert.rejects(
    doomed.invoke("inv-doomed", "never", [], none),
    (error) => error instanceof GuestError && error.code === "timeout",
  );
  assert.equal(await doomed.exited, "timeout");
  assert.deepEqual(await sibling.invoke("inv-sibling-3", "after-0", [], none), "after-0");
  assert.equal(runs(), 2, "control: the live process's timeout restarted the workspace");
});
