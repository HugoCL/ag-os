import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { BundleId, CallResult, ProcessLimits, ProcessSpec } from "../../protocol/src/index.ts";
import { DEFAULT_LIMITS, DriverInterrupted, GuestError } from "../../protocol/src/index.ts";
import { ContainerProcess, containerArgs } from "./driver.ts";

const spec = {
  processId: "p1",
  appId: "a1",
  runtime: "container",
  bundle: { id: "b" as BundleId, entry: "main.js", files: new Map() },
  bindings: [],
  limits: DEFAULT_LIMITS,
} as unknown as ProcessSpec;
const options = { runtime: "runsc", image: "agos-guest:x", codeDir: "/code", name: "agos-1", sandbox: true };

test("runs the container with no network, a read-only root, no capabilities, and the default limits", () => {
  const args = containerArgs(spec, options).join(" ");
  for (const flag of [
    "--runtime runsc",
    "--network none",
    "--read-only",
    "--cap-drop ALL",
    "--security-opt no-new-privileges",
    "--user 65534:65534",
    "--pids-limit 64",
    `--memory ${256 * 1024 * 1024}`,
    `--memory-swap ${256 * 1024 * 1024}`,
    "--cpus 1",
    "--volume /code:/app:ro",
  ]) {
    assert.ok(args.includes(flag), flag);
  }
  assert.ok(args.endsWith(" agos-guest:x"));
  assert.doesNotMatch(args, /--env|-e |--privileged|host-gateway/);
});

test("the control turns every restriction off and keeps the limits", () => {
  const args = containerArgs(spec, { ...options, sandbox: false }).join(" ");
  for (const flag of ["--network none", "--read-only", "--cap-drop", "no-new-privileges", "65534"]) {
    assert.ok(!args.includes(flag), flag);
  }
  assert.ok(args.includes("--pids-limit 64"));
});

test("only the unsandboxed control can use the internal conformance network", () => {
  const controlNetwork = "agos-test";
  assert.match(containerArgs(spec, { ...options, controlNetwork }).join(" "), /--network none/);
  const control = containerArgs(spec, { ...options, sandbox: false, controlNetwork }).join(" ");
  assert.match(control, /--network agos-test/);
  assert.doesNotMatch(control, /host-gateway/);
});

const call = (id: number, invocation = "inv-1") =>
  JSON.stringify({ type: "call", id, invocation, binding: "NOTES", method: "get", args: ["k"] });

/** A ContainerProcess over a node child that plays the guest with `script`, with a kernel that counts calls. */
function guest(
  script: string,
  options: {
    value?: CallResult;
    limits?: Partial<Pick<ProcessLimits, "frameBytes" | "invokeMs" | "stderrBytes">>;
    stderrLogPath?: string;
  } = {},
) {
  const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"] });
  const calls: string[] = [];
  /** `call:<invocation>` when the kernel got a call, and whatever a test pushes when `ended` runs. */
  const order: string[] = [];
  const kernel = {
    call: async (invocation: string, binding: string, method: string) => {
      calls.push(`${invocation} ${binding}.${method}`);
      order.push(`call:${invocation}`);
      return options.value ?? { status: "done", value: null };
    },
  };
  const limits = {
    frameBytes: options.limits?.frameBytes ?? DEFAULT_LIMITS.frameBytes,
    invokeMs: options.limits?.invokeMs ?? 5000,
    stderrBytes: options.limits?.stderrBytes ?? 1024,
  };
  return {
    handle: new ContainerProcess(child, `agos-test-${process.pid}`, kernel, limits, options.stderrLogPath),
    calls,
    order,
  };
}

test("a guest may use its bindings while it starts, before ready", async () => {
  const { handle, calls } = guest(`
    let step = 0;
    process.stdin.on("data", () => {
      step++;
      if (step === 1) process.stdout.write(${JSON.stringify(call(0))} + "\\n");
      else if (step === 2) process.stdout.write('{"type":"ready"}\\n');
    });`);
  await handle.start("main.js", ["NOTES"]);
  assert.deepEqual(calls, ["inv-1 NOTES.get"]);
  await handle.stop();
});

test("frames after a protocol violation in the same chunk reach no resource", async () => {
  const { handle, calls } = guest(`
    process.stdin.once("data", () =>
      process.stdout.write('{"type":"result","id":9,"result":{"status":"done","value":1}}\\n' + ${JSON.stringify(call(0))} + "\\n"));
    setInterval(() => {}, 1000);`);
  await handle.start("main.js", ["NOTES"]).catch(() => {});
  assert.equal(await handle.exited, "protocol_violation");
  assert.deepEqual(calls, []);
});

test("a guest that sends calls and never reads the answers is stopped", async () => {
  const { handle } = guest(
    `
    process.stdin.once("data", () => {
      process.stdin.pause();
      process.stdout.write('{"type":"ready"}\\n');
      for (let id = 0; id < 40; id++) process.stdout.write(${JSON.stringify(call(0))}.replace('"id":0', '"id":' + id) + "\\n");
    });
    setInterval(() => {}, 1000);`,
    { value: { status: "done", value: "x".repeat(900_000) } },
  );
  await handle.start("main.js", ["NOTES"]);
  assert.equal(await handle.exited, "protocol_violation");
});

test("stops with protocol_violation on oversized frame, invalid JSON, unknown shape, and endless stdout", async () => {
  const cases = [
    {
      name: "oversized frame",
      script: `process.stdin.once("data", () => { process.stdout.write('{"type":"ready"}\\n'); process.stdout.write(JSON.stringify({type:"call",id:0,invocation:"inv-1",binding:"NOTES",method:"get",args:["x".repeat(600)]}) + "\\n"); }); setInterval(() => {}, 1000);`,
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
    const { handle } = guest(item.script, { limits: { frameBytes: 512 } });
    await handle.start("main.js", ["NOTES"]).catch(() => {});
    assert.equal(await handle.exited, "protocol_violation", item.name);
  }
});

test("caps stderr host log file at stderrBytes during a flood and keeps small logs intact", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agos-stderr-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const smallLog = join(dir, "small.stderr.log");
  const small = guest(
    `process.stdin.once("data", () => { process.stderr.write("hola stderr\\n"); process.stdout.write('{"type":"ready"}\\n'); }); setInterval(() => {}, 1000);`,
    { limits: { stderrBytes: 256 }, stderrLogPath: smallLog },
  );
  await small.handle.start("main.js", []);
  await small.handle.stop();
  assert.equal(readFileSync(smallLog, "utf8"), "hola stderr\n");

  const floodLog = join(dir, "flood.stderr.log");
  const flood = guest(
    `process.stdin.once("data", () => {
      process.stdout.write('{"type":"ready"}\\n');
      for (let i = 0; i < 64; i++) process.stderr.write("e".repeat(128));
      setTimeout(() => process.exit(0), 50);
    });`,
    { limits: { stderrBytes: 256 }, stderrLogPath: floodLog },
  );
  await flood.handle.start("main.js", []);
  await flood.handle.exited;
  assert.equal(statSync(floodLog).size, 256);
});

test("stopping a container rejects an in-flight invoke with DriverInterrupted, and a later call stays stopped", async () => {
  const { handle } = guest(`
    process.stdin.on("data", (chunk) => {
      for (const line of chunk.toString().split("\\n").filter(Boolean)) {
        const frame = JSON.parse(line);
        if (frame.type === "hello") process.stdout.write('{"type":"ready"}\\n');
        if (frame.type === "invoke" && frame.method === "quick") {
          process.stdout.write(JSON.stringify({ type: "result", id: frame.id, result: { status: "done", value: "listo" } }) + "\\n");
        }
      }
    });
    setInterval(() => {}, 1000);`);
  await handle.start("main.js", []);
  assert.equal(
    await handle.invoke("inv-ok", "quick", [], () => {}),
    "listo",
    "control: an invoke that finished is returned",
  );
  const pending = handle.invoke("inv-hang", "hang", [], () => {});
  const rejected = assert.rejects(pending, (error) => error instanceof DriverInterrupted);
  await handle.stop();
  await rejected;
  await assert.rejects(
    handle.invoke("inv-after", "quick", [], () => {}),
    (error) => error instanceof GuestError && !(error instanceof DriverInterrupted) && error.code === "process_stopped",
    "control: a call that never started is not an interruption",
  );
});

test("rejects invoke with timeout and exits with timeout when guest never answers", async () => {
  const { handle } = guest(
    `process.stdin.once("data", () => { process.stdout.write('{"type":"ready"}\\n'); }); setInterval(() => {}, 1000);`,
    { limits: { invokeMs: 120 } },
  );
  await handle.start("main.js", []);
  let ended = 0;
  await assert.rejects(
    handle.invoke("inv-hang", "hang", [], () => void ended++),
    { code: "timeout" },
  );
  assert.equal(ended, 1, "the driver closed admission when the timeout fired");
  assert.equal(await handle.exited, "timeout");
});

test("records oom exit reason when child exits with code 137", async () => {
  const { handle } = guest(
    `process.stdin.once("data", () => { process.stdout.write('{"type":"ready"}\\n'); setTimeout(() => process.exit(137), 20); });`,
  );
  await handle.start("main.js", []);
  assert.equal(await handle.exited, "oom");
});

test("the invoke frame carries the id of the kernel and the call frame brings it back", async () => {
  const { handle, calls } = guest(`
    process.stdin.on("data", (chunk) => {
      for (const line of chunk.toString().split("\\n").filter(Boolean)) {
        const frame = JSON.parse(line);
        if (frame.type === "hello") process.stdout.write('{"type":"ready"}\\n');
        if (frame.type === "invoke") {
          const request = { type: "call", id: 7, invocation: frame.invocation, binding: "NOTES", method: "get", args: ["k"] };
          process.stdout.write(JSON.stringify(request) + "\\n");
          globalThis.invoke = frame;
        }
        if (frame.type === "result" && frame.id === 7) {
          const result = { status: "done", value: globalThis.invoke.invocation };
          process.stdout.write(JSON.stringify({ type: "result", id: globalThis.invoke.id, result }) + "\\n");
        }
      }
    });`);
  await handle.start("main.js", ["NOTES"]);
  assert.equal(await handle.invoke("7f9c1c0e-0001", "get", [], () => {}), "7f9c1c0e-0001");
  assert.deepEqual(calls, ["7f9c1c0e-0001 NOTES.get"]);
  await handle.stop();
});

test("a call frame without an invocation id is a protocol violation that reaches no resource", async () => {
  const { invocation: _, ...bare } = JSON.parse(call(0));
  const { handle, calls } = guest(`
    process.stdin.once("data", () => process.stdout.write('{"type":"ready"}\\n' + ${JSON.stringify(JSON.stringify(bare))} + "\\n"));
    setInterval(() => {}, 1000);`);
  await handle.start("main.js", ["NOTES"]).catch(() => {});
  assert.equal(await handle.exited, "protocol_violation");
  assert.deepEqual(calls, []);
});

/** A guest that answers its invoke with a result frame and a call frame in one write, in the order given. */
const sameChunk = (order: "result-first" | "call-first") => `
  let invoke;
  process.stdin.on("data", (chunk) => {
    for (const line of chunk.toString().split("\\n").filter(Boolean)) {
      const frame = JSON.parse(line);
      if (frame.type === "hello") process.stdout.write('{"type":"ready"}\\n');
      if (frame.type === "invoke") {
        const result = JSON.stringify({ type: "result", id: frame.id, result: { status: "done", value: "result" } });
        const call = JSON.stringify({ type: "call", id: 3, invocation: frame.invocation, binding: "NOTES", method: "get", args: ["k"] });
        process.stdout.write(${order === "result-first" ? "[result, call]" : "[call, result]"}.join("\\n") + "\\n");
      }
    }
  });`;

test("the driver tells the kernel that an invoke ended before it handles a call frame that follows the result", async () => {
  const { handle, order } = guest(sameChunk("result-first"));
  await handle.start("main.js", ["NOTES"]);
  assert.equal(await handle.invoke("inv-same", "go", [], () => void order.push("ended")), "result");
  assert.deepEqual(
    order,
    ["ended", "call:inv-same"],
    "admission closed before the later call frame reached the kernel",
  );
  await handle.stop();
});

test("a call frame that precedes the result in the same chunk reaches the kernel first (control)", async () => {
  const { handle, order } = guest(sameChunk("call-first"));
  await handle.start("main.js", ["NOTES"]);
  assert.equal(await handle.invoke("inv-same", "go", [], () => void order.push("ended")), "result");
  assert.deepEqual(order, ["call:inv-same", "ended"]);
  await handle.stop();
});
