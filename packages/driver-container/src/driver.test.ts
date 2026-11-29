import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import type { BundleId, CallResult, ProcessSpec } from "../../protocol/src/index.ts";
import { DEFAULT_LIMITS } from "../../protocol/src/index.ts";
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

const call = (id: number) => JSON.stringify({ type: "call", id, binding: "NOTES", method: "get", args: ["k"] });

/** A ContainerProcess over a node child that plays the guest with `script`, with a kernel that counts calls. */
function guest(script: string, value: CallResult = { status: "done", value: null }) {
  const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"] });
  const calls: string[] = [];
  const kernel = {
    call: async (binding: string, method: string) => {
      calls.push(`${binding}.${method}`);
      return value;
    },
  };
  return { handle: new ContainerProcess(child, `agos-test-${process.pid}`, kernel, 5000, 1024), calls };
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
  assert.deepEqual(calls, ["NOTES.get"]);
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
    { status: "done", value: "x".repeat(900_000) },
  );
  await handle.start("main.js", ["NOTES"]);
  assert.equal(await handle.exited, "protocol_violation");
});
