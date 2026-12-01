import assert from "node:assert/strict";
import { type ChildProcessByStdio, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { type TestContext, test } from "node:test";
import type { Frame } from "../../protocol/src/guest.ts";
import { encodeFrame, FrameReader } from "../../protocol/src/guest.ts";
import type { JsonValue } from "../../protocol/src/json.ts";

const SHIM = new URL("./shim.ts", import.meta.url).pathname;
type Call = Extract<Frame, { type: "call" }>;

/** Runs the real shim in a child process, with the test as the kernel on its standard input and output. */
async function shim(t: TestContext, source: string) {
  const dir = mkdtempSync(join(tmpdir(), "agos-shim-"));
  writeFileSync(join(dir, "app.mjs"), source);
  const child: ChildProcessByStdio<Writable, Readable, Readable> = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", SHIM],
    { env: { ...process.env, AGOS_APP_DIR: dir }, stdio: ["pipe", "pipe", "pipe"] },
  );
  t.after(() => {
    child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  });
  const reader = new FrameReader();
  const seen: Frame[] = [];
  const waiting: (() => void)[] = [];
  child.stdout.on("data", (chunk: Buffer) => {
    seen.push(...reader.push(chunk));
    for (const wake of waiting.splice(0)) wake();
  });
  const next = async <T extends Frame["type"]>(
    type: T,
    match: (frame: Extract<Frame, { type: T }>) => boolean,
    waitMs = 3000,
  ) => {
    const deadline = Date.now() + waitMs;
    for (;;) {
      const at = seen.findIndex((frame) => frame.type === type && match(frame as Extract<Frame, { type: T }>));
      if (at >= 0) return seen.splice(at, 1)[0] as Extract<Frame, { type: T }>;
      if (Date.now() > deadline) throw new Error(`No ${type} frame arrived.`);
      await new Promise<void>((resolve) => {
        waiting.push(resolve);
        setTimeout(resolve, 50);
      });
    }
  };
  const send = (frame: Frame) => child.stdin.write(encodeFrame(frame));
  send({ type: "hello", entry: "app.mjs", bindings: ["NOTES"] });
  await next("ready", () => true);
  let invokeId = 0;
  const invoke = (invocation: string, method: string, args: JsonValue[] = []) => {
    const id = invokeId++;
    send({ type: "invoke", id, invocation, method, args });
    return id;
  };
  const answer = (call: Call, value: JsonValue) =>
    send({ type: "result", id: call.id, result: { status: "done", value } });
  const outcome = async (id: number) => (await next("result", (frame) => frame.id === id)).result;
  return { next, send, invoke, answer, outcome };
}

const APP = `
export default class App {
  constructor(env) {
    this.env = env;
    this.early = this.env.NOTES.get("constructor").then(() => "sent", (error) => error.code);
  }
  async early_() { return this.early; }
  async get(key) { return this.env.NOTES.get(key); }
  async both() {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return this.env.NOTES.get("both");
  }
  async unawaited(key) {
    this.late = new Promise((resolve) => setTimeout(resolve, 20)).then(
      () => this.env.NOTES.get(key).then(() => "sent", (error) => error.code),
    );
    return "returned";
  }
  async lateResult() { return this.late; }
  async dropped() {
    setTimeout(() => { void this.env.NOTES.put("k", "v"); }, 20);
    return "returned";
  }
  get viaGetter() {
    const call = this.env.NOTES.get("getter");
    return async () => call;
  }
  viaThenable() {
    return { then: (resolve, reject) => this.env.NOTES.get("thenable").then(resolve, reject) };
  }
  async ping() { return "pong"; }
}
`;

test("the shim stamps each call with the invocation that made it", async (t) => {
  const guest = await shim(t, APP);
  guest.invoke("inv-one", "get", ["k"]);
  const call = await guest.next("call", () => true);
  assert.equal(call.invocation, "inv-one");
  assert.equal(call.binding, "NOTES");
  guest.answer(call, "v");
  assert.deepEqual(await guest.outcome(0), { status: "done", value: "v" });
});

test("two concurrent invocations each call under their own id", async (t) => {
  const guest = await shim(t, APP);
  const first = guest.invoke("inv-slow", "both");
  const second = guest.invoke("inv-fast", "get", ["fast"]);
  const fast = await guest.next("call", (frame) => frame.args[0] === "fast");
  assert.equal(fast.invocation, "inv-fast", "the later invoke arrived while the first one was waiting");
  guest.answer(fast, "fast");
  assert.deepEqual(await guest.outcome(second), { status: "done", value: "fast" });
  const slow = await guest.next("call", (frame) => frame.args[0] === "both");
  assert.equal(slow.invocation, "inv-slow", "the first call is not stamped with the id of the later invocation");
  guest.answer(slow, "slow");
  assert.deepEqual(await guest.outcome(first), { status: "done", value: "slow" });
});

test("a call that a timer makes after the result never leaves the guest", async (t) => {
  const guest = await shim(t, APP);
  const first = guest.invoke("inv-late", "unawaited", ["late"]);
  assert.deepEqual(await guest.outcome(first), { status: "done", value: "returned" });
  await new Promise((resolve) => setTimeout(resolve, 80));
  const second = guest.invoke("inv-next", "lateResult");
  assert.deepEqual(
    await guest.outcome(second),
    { status: "done", value: "no_invocation" },
    "the App got an error and keeps running",
  );
  assert.deepEqual(await guest.outcome(guest.invoke("inv-ping", "ping")), { status: "done", value: "pong" });
  // The shim wrote no call frame for the late call, so the only frames it ever sent were results.
  await assert.rejects(
    guest.next("call", () => true, 150),
    { message: "No call frame arrived." },
  );
});

test("control: the same call made inside the invocation does leave the guest", async (t) => {
  const guest = await shim(t, APP);
  guest.invoke("inv-live", "get", ["late"]);
  const call = await guest.next("call", () => true);
  assert.equal(call.args[0], "late");
  assert.equal(call.invocation, "inv-live");
});

test("a call from the constructor has no invocation and is rejected", async (t) => {
  const guest = await shim(t, APP);
  assert.deepEqual(await guest.outcome(guest.invoke("inv-early", "early_")), {
    status: "done",
    value: "no_invocation",
  });
});

test("a late call that the App drops does not take the App down", async (t) => {
  const guest = await shim(t, APP);
  assert.deepEqual(await guest.outcome(guest.invoke("inv-drop", "dropped")), { status: "done", value: "returned" });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(
    await guest.outcome(guest.invoke("inv-after", "ping")),
    { status: "done", value: "pong" },
    "control: the process is alive and answers",
  );
});

test("a getter that makes a capability call runs inside the invocation", async (t) => {
  const guest = await shim(t, APP);
  const id = guest.invoke("inv-getter", "viaGetter");
  const call = await guest.next("call", () => true);
  assert.equal(call.invocation, "inv-getter");
  assert.equal(call.args[0], "getter");
  guest.answer(call, "g");
  assert.deepEqual(await guest.outcome(id), { status: "done", value: "g" });
});

test("a thenable that makes a capability call runs inside the invocation", async (t) => {
  const guest = await shim(t, APP);
  const id = guest.invoke("inv-thenable", "viaThenable");
  const call = await guest.next("call", () => true);
  assert.equal(call.invocation, "inv-thenable");
  assert.equal(call.args[0], "thenable");
  guest.answer(call, "t");
  assert.deepEqual(await guest.outcome(id), { status: "done", value: "t" });
});

test("the shim distinguishes an absent method from an App error", async (t) => {
  const guest = await shim(
    t,
    `
    export default class App {
      init() { throw Object.assign(new Error("Método desconocido."), { code: "unknown_method" }); }
    }
  `,
  );
  assert.deepEqual(await guest.outcome(guest.invoke("inv-present", "init")), {
    status: "error",
    code: "unknown_method",
    message: "Método desconocido.",
  });
  assert.deepEqual(await guest.outcome(guest.invoke("inv-missing", "missing")), { status: "method_not_found" });
});
