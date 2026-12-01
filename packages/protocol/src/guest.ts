import type { ActionId } from "./ids.ts";
import { type JsonValue, parseJsonValue } from "./json.ts";

/** Frames larger than this are a protocol violation. The reader checks it before it parses. */
export const MAX_FRAME_BYTES = 1024 * 1024;

export type CallResult =
  | { status: "done"; value: JsonValue }
  | { status: "pending"; actionId: ActionId }
  | { status: "error"; code: string; message: string };

export type MethodNotFound = { status: "method_not_found" };

export type Frame =
  | { type: "hello"; entry: string; bindings: string[] }
  | { type: "ready" }
  | { type: "invoke"; id: number; invocation: string; method: string; args: JsonValue[] }
  | { type: "call"; id: number; invocation: string; binding: string; method: string; args: JsonValue[] }
  | { type: "result"; id: number; result: CallResult | MethodNotFound };

export class ProtocolViolation extends Error {}

const isId = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
export const MAX_INVOCATION_CHARS = 64;
/** The id that the kernel minted for one invocation. Frame `id` fields only match a `result` to its frame. */
export const isInvocation = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= MAX_INVOCATION_CHARS;
const isName = (value: unknown) => typeof value === "string" && value.length > 0 && value.length <= 256;
const MAX_ENTRY_BYTES = 1024;
const isEntry = (value: unknown) =>
  typeof value === "string" && value.length > 0 && new TextEncoder().encode(value).length <= MAX_ENTRY_BYTES;
const isArgs = (value: unknown): value is JsonValue[] => Array.isArray(value);

function hasExactly(value: Record<string, unknown>, keys: string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

export function isMethodNotFound(value: unknown): value is MethodNotFound {
  return (
    typeof value === "object" &&
    value !== null &&
    "status" in value &&
    value.status === "method_not_found" &&
    Object.hasOwn(value, "status") &&
    Object.keys(value).length === 1
  );
}

function callResult(value: unknown): CallResult | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const result = value as Record<string, unknown>;
  switch (result.status) {
    case "done":
      return hasExactly(result, ["status", "value"]) ? (result as CallResult) : undefined;
    case "pending":
      return hasExactly(result, ["status", "actionId"]) && isName(result.actionId) ? (result as CallResult) : undefined;
    case "error":
      return hasExactly(result, ["status", "code", "message"]) &&
        isName(result.code) &&
        typeof result.message === "string"
        ? (result as CallResult)
        : undefined;
  }
  return undefined;
}

/** Checks the shape of a parsed value. Every frame has exactly the keys of its type. */
export function frameFrom(value: unknown): Frame {
  const parsed = parseJsonValue(value);
  if (!parsed.ok || typeof parsed.value !== "object" || parsed.value === null || Array.isArray(parsed.value)) {
    throw new ProtocolViolation("Trama con forma desconocida.");
  }
  const frame = parsed.value;
  const ok = (() => {
    switch (frame.type) {
      case "hello":
        return (
          hasExactly(frame, ["type", "entry", "bindings"]) &&
          isEntry(frame.entry) &&
          Array.isArray(frame.bindings) &&
          frame.bindings.every(isName)
        );
      case "ready":
        return hasExactly(frame, ["type"]);
      case "invoke":
        return (
          hasExactly(frame, ["type", "id", "invocation", "method", "args"]) &&
          isId(frame.id) &&
          isInvocation(frame.invocation) &&
          isName(frame.method) &&
          isArgs(frame.args)
        );
      case "call":
        return (
          hasExactly(frame, ["type", "id", "invocation", "binding", "method", "args"]) &&
          isId(frame.id) &&
          isInvocation(frame.invocation) &&
          isName(frame.binding) &&
          isName(frame.method) &&
          isArgs(frame.args)
        );
      case "result":
        return (
          hasExactly(frame, ["type", "id", "result"]) &&
          isId(frame.id) &&
          (isMethodNotFound(frame.result) || callResult(frame.result) !== undefined)
        );
    }
    return false;
  })();
  if (!ok) throw new ProtocolViolation("Trama con forma desconocida.");
  return frame as Frame;
}

export function encodeFrame(frame: Frame, maxBytes = MAX_FRAME_BYTES): string {
  const line = `${JSON.stringify(frameFrom(frame))}\n`;
  if (Buffer.byteLength(line) > Math.min(MAX_FRAME_BYTES, maxBytes))
    throw new ProtocolViolation("Trama demasiado grande.");
  return line;
}

export function decodeFrame(line: string, maxBytes = MAX_FRAME_BYTES): Frame {
  if (Buffer.byteLength(line) > Math.min(MAX_FRAME_BYTES, maxBytes))
    throw new ProtocolViolation("Trama demasiado grande.");
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new ProtocolViolation("La trama no es JSON.");
  }
  return frameFrom(value);
}

/**
 * Splits a byte stream into frames, one per line. It throws a ProtocolViolation as soon as a line
 * grows past the limit, so a peer that never sends a newline cannot fill the memory of the reader.
 */
export class FrameReader {
  #maxBytes: number;
  #pending: Buffer[] = [];
  #pendingBytes = 0;

  constructor(maxBytes = MAX_FRAME_BYTES) {
    this.#maxBytes = Math.min(MAX_FRAME_BYTES, maxBytes);
  }

  get pendingBytes(): number {
    return this.#pendingBytes;
  }

  push(chunk: Uint8Array): Frame[] {
    const frames: Frame[] = [];
    let start = 0;
    for (let at = chunk.indexOf(10); at >= 0; at = chunk.indexOf(10, start)) {
      this.#append(chunk.subarray(start, at));
      const line = Buffer.concat(this.#pending).toString("utf8");
      this.#pending = [];
      this.#pendingBytes = 0;
      frames.push(decodeFrame(line, this.#maxBytes));
      start = at + 1;
    }
    this.#append(chunk.subarray(start));
    return frames;
  }

  #append(part: Uint8Array) {
    if (this.#pendingBytes + part.byteLength > this.#maxBytes) {
      this.#pending = [];
      this.#pendingBytes = 0;
      throw new ProtocolViolation("Trama demasiado grande.");
    }
    this.#pendingBytes += part.byteLength;
    if (part.byteLength > 0) this.#pending.push(Buffer.from(part));
  }
}
