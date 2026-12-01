import assert from "node:assert/strict";
import { test } from "node:test";
import type { Frame } from "./guest.ts";
import { decodeFrame, encodeFrame, FrameReader, MAX_FRAME_BYTES, ProtocolViolation } from "./guest.ts";
import type { ActionId } from "./ids.ts";

const frames: Frame[] = [
  { type: "hello", entry: "server.js", bindings: ["NOTES"] },
  { type: "ready" },
  { type: "invoke", id: 0, invocation: "7f9c1c0e-5b7e-4c53-9d57-2d5e0a1f3b11", method: "getNote", args: ["a"] },
  {
    type: "call",
    id: 1,
    invocation: "7f9c1c0e-5b7e-4c53-9d57-2d5e0a1f3b11",
    binding: "NOTES",
    method: "get",
    args: ["a", { b: [1, null] }],
  },
  { type: "result", id: 1, result: { status: "done", value: "hola" } },
  { type: "result", id: 2, result: { status: "pending", actionId: "accion-1" as ActionId } },
  { type: "result", id: 3, result: { status: "error", code: "no_grant", message: "No hay una grant." } },
];

test("a lower process frame limit bounds both directions", () => {
  const frame = frames[0] as Frame;
  assert.throws(() => encodeFrame(frame, 16), ProtocolViolation);
  assert.throws(() => new FrameReader(16).push(Buffer.from(encodeFrame(frame))), ProtocolViolation);
});

test("encodes and decodes the five frame types and the three call results", () => {
  for (const frame of frames) {
    const line = encodeFrame(frame);
    assert.ok(line.endsWith("\n"));
    assert.deepEqual(decodeFrame(line.slice(0, -1)), frame);
  }
});

test("refuses a frame that is too large, is not JSON, or has an unknown shape", () => {
  const big = JSON.stringify({
    type: "invoke",
    id: 0,
    invocation: "i",
    method: "m",
    args: ["x".repeat(MAX_FRAME_BYTES)],
  });
  assert.throws(() => decodeFrame(big), { message: "Trama demasiado grande." });
  assert.throws(() => encodeFrame(JSON.parse(big)), ProtocolViolation);
  assert.throws(() => decodeFrame("this is not a frame"), { message: "La trama no es JSON." });
  for (const shape of [
    { not: "a message" },
    [],
    null,
    "ready",
    { type: "bye" },
    { type: "ready", extra: 1 },
    { type: "invoke", id: -1, invocation: "i", method: "m", args: [] },
    { type: "invoke", id: 1.5, invocation: "i", method: "m", args: [] },
    { type: "invoke", id: 0, invocation: "i", method: "", args: [] },
    { type: "invoke", id: 0, invocation: "i", method: "m", args: {} },
    { type: "call", id: 0, invocation: "i", binding: "NOTES", method: "get", args: [], processId: "otro" },
    { type: "call", id: 0, invocation: "i", method: "get", args: [] },
    { type: "hello", entry: "a.js", bindings: [1] },
    { type: "result", id: 0, result: { status: "done" } },
    { type: "result", id: 0, result: { status: "done", value: 1, extra: true } },
    { type: "result", id: 0, result: { status: "pending" } },
    { type: "result", id: 0, result: { status: "error", code: "x" } },
    { type: "result", id: 0, result: { status: "maybe", value: 1 } },
  ]) {
    assert.throws(
      () => decodeFrame(JSON.stringify(shape)),
      { message: "Trama con forma desconocida." },
      JSON.stringify(shape),
    );
  }
});

test("splits a stream into frames and stops a line that never ends before it fills memory", () => {
  const reader = new FrameReader();
  const bytes = Buffer.from(encodeFrame(frames[0] as Frame) + encodeFrame(frames[1] as Frame));
  assert.deepEqual(reader.push(bytes.subarray(0, 10)), []);
  assert.deepEqual(reader.push(bytes.subarray(10)), [frames[0], frames[1]]);
  const endless = new FrameReader();
  const chunk = Buffer.alloc(64 * 1024, 0x78);
  assert.throws(
    () => {
      for (let sent = 0; sent <= MAX_FRAME_BYTES; sent += chunk.byteLength) endless.push(chunk);
    },
    { message: "Trama demasiado grande." },
  );
});

test("hello takes any entry path that a bundle accepts", () => {
  const entry = `${"d/".repeat(200)}main.js`;
  assert.deepEqual(decodeFrame(encodeFrame({ type: "hello", entry, bindings: [] })), {
    type: "hello",
    entry,
    bindings: [],
  });
  assert.throws(() => encodeFrame({ type: "hello", entry: "x".repeat(1025), bindings: [] }), ProtocolViolation);
});

test("enforces exact frame size boundaries on encode, decode, and FrameReader", () => {
  const limit = 256;
  const overhead = Buffer.byteLength(
    JSON.stringify({ type: "invoke", id: 0, invocation: "i", method: "m", args: [""] }),
  );
  const exactPayload = "a".repeat(limit - overhead);
  const exactFrame: Frame = { type: "invoke", id: 0, invocation: "i", method: "m", args: [exactPayload] };
  const exactLine = JSON.stringify(exactFrame);
  assert.equal(Buffer.byteLength(exactLine), limit);

  // decodeFrame accepts exact limit and rejects limit + 1
  assert.deepEqual(decodeFrame(exactLine, limit), exactFrame);
  const overFrame: Frame = { type: "invoke", id: 0, invocation: "i", method: "m", args: [`${exactPayload}b`] };
  assert.throws(() => decodeFrame(JSON.stringify(overFrame), limit), { message: "Trama demasiado grande." });

  // encodeFrame includes trailing newline in its byte limit
  const exactEncodeFrame: Frame = {
    type: "invoke",
    id: 0,
    invocation: "i",
    method: "m",
    args: ["a".repeat(limit - overhead - 1)],
  };
  assert.equal(Buffer.byteLength(encodeFrame(exactEncodeFrame, limit)), limit);
  assert.throws(() => encodeFrame(exactFrame, limit), { message: "Trama demasiado grande." });

  // FrameReader accepts exact limit and rejects limit + 1 without buffering past limit
  const reader = new FrameReader(limit);
  assert.deepEqual(reader.push(Buffer.from(`${exactLine}\n`)), [exactFrame]);
  assert.equal(reader.pendingBytes, 0);

  const partial = new FrameReader(limit);
  partial.push(Buffer.alloc(limit, 0x61));
  assert.equal(partial.pendingBytes, limit);
  assert.throws(() => partial.push(Buffer.alloc(1, 0x61)), { message: "Trama demasiado grande." });
  assert.equal(partial.pendingBytes, 0);
});

test("invoke and call frames need an invocation id of 1 to 64 characters", () => {
  const invoke = { type: "invoke", id: 0, method: "m", args: [] };
  const call = { type: "call", id: 0, binding: "NOTES", method: "get", args: [] };
  for (const base of [invoke, call]) {
    assert.deepEqual(decodeFrame(JSON.stringify({ ...base, invocation: "a".repeat(64) })), {
      ...base,
      invocation: "a".repeat(64),
    });
    for (const invocation of [undefined, "", "a".repeat(65), 7, null, ["i"], { id: "i" }]) {
      assert.throws(
        () => decodeFrame(JSON.stringify({ ...base, invocation })),
        { message: "Trama con forma desconocida." },
        `${base.type} ${JSON.stringify(invocation)}`,
      );
    }
    assert.throws(() => decodeFrame(JSON.stringify(base)), { message: "Trama con forma desconocida." });
    assert.throws(() => decodeFrame(JSON.stringify({ ...base, invocation: "i", extra: 1 })), {
      message: "Trama con forma desconocida.",
    });
  }
});
