import type { CallResult, JsonValue, MethodNotFound } from "@ag-os/protocol";
import { isMethodNotFound, MAX_FRAME_BYTES, ProtocolViolation, parseJsonValue } from "@ag-os/protocol";

export type SupervisorFrame =
  | { type: "ready" }
  | { type: "exited"; code: number | null; signal: string | null }
  | { type: "pong"; id: number; ok: boolean }
  | { type: "load_result"; id: number; result: CallResult }
  | { type: "invoke_result"; id: number; result: CallResult | MethodNotFound }
  | { type: "invoke_cancelled"; id: number }
  | {
      type: "call";
      id: number;
      processId: string;
      invocation: string;
      binding: string;
      method: string;
      args: JsonValue[];
    };

const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isName = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 256;

/** The id that the kernel minted for an invocation, as the guest protocol bounds it. */
const isInvocation = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 64;

function hasExactly(value: Record<string, unknown>, keys: string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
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

export function decodeSupervisorFrame(line: string, maxBytes = MAX_FRAME_BYTES): SupervisorFrame {
  if (Buffer.byteLength(line) > maxBytes) throw new ProtocolViolation("Trama demasiado grande.");
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    throw new ProtocolViolation("La trama no es JSON.");
  }
  const parsed = parseJsonValue(raw);
  if (!parsed.ok || typeof parsed.value !== "object" || parsed.value === null || Array.isArray(parsed.value)) {
    throw new ProtocolViolation("Trama con forma desconocida.");
  }
  const frame = parsed.value;
  const ok = (() => {
    switch (frame.type) {
      case "ready":
        return hasExactly(frame, ["type"]);
      case "exited":
        return (
          hasExactly(frame, ["type", "code", "signal"]) &&
          (frame.code === null || typeof frame.code === "number") &&
          (frame.signal === null || typeof frame.signal === "string")
        );
      case "pong":
        return hasExactly(frame, ["type", "id", "ok"]) && isId(frame.id) && typeof frame.ok === "boolean";
      case "load_result":
      case "invoke_result":
        return (
          hasExactly(frame, ["type", "id", "result"]) &&
          isId(frame.id) &&
          (callResult(frame.result) !== undefined || (frame.type === "invoke_result" && isMethodNotFound(frame.result)))
        );
      case "invoke_cancelled":
        return hasExactly(frame, ["type", "id"]) && isId(frame.id);
      case "call":
        return (
          hasExactly(frame, ["type", "id", "processId", "invocation", "binding", "method", "args"]) &&
          isId(frame.id) &&
          isName(frame.processId) &&
          isInvocation(frame.invocation) &&
          isName(frame.binding) &&
          isName(frame.method) &&
          Array.isArray(frame.args)
        );
    }
    return false;
  })();
  if (!ok) throw new ProtocolViolation("Trama con forma desconocida.");
  return frame as SupervisorFrame;
}

/** Splits a byte stream from the boundary container into validated supervisor frames without exceeding maxBytes. */
export class SupervisorFrameReader {
  #maxBytes: number;
  #pending: Buffer[] = [];
  #pendingBytes = 0;

  constructor(maxBytes = MAX_FRAME_BYTES) {
    this.#maxBytes = maxBytes;
  }

  get pendingBytes(): number {
    return this.#pendingBytes;
  }

  push(chunk: Uint8Array): SupervisorFrame[] {
    const frames: SupervisorFrame[] = [];
    let start = 0;
    for (let at = chunk.indexOf(10); at >= 0; at = chunk.indexOf(10, start)) {
      this.#append(chunk.subarray(start, at));
      const line = Buffer.concat(this.#pending).toString("utf8");
      this.#pending = [];
      this.#pendingBytes = 0;
      frames.push(decodeSupervisorFrame(line, this.#maxBytes));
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
