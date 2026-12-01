// Runs inside the sandbox. It imports only the guest codec by relative path, so the image needs no node_modules.
import { AsyncLocalStorage } from "node:async_hooks";
import { join } from "node:path";
import { exit, stdin, stdout } from "node:process";
import { pathToFileURL } from "node:url";
import type { CallResult, Frame, MethodNotFound } from "../../protocol/src/guest.ts";
import { encodeFrame, FrameReader } from "../../protocol/src/guest.ts";
import type { JsonValue } from "../../protocol/src/json.ts";

const APP_DIR = process.env.AGOS_APP_DIR ?? "/app";
const MAX_MESSAGE = 1000;

type Pending = { resolve(value: unknown): void; reject(error: Error): void };
type GuestApp = Record<string, unknown>;

/** The invocation that App code runs in. `active` ends before `result` goes out, so a late call never leaves. */
type Invocation = { id: string; active: boolean };

const pending = new Map<number, Pending>();
const invocations = new AsyncLocalStorage<Invocation>();
let nextCall = 0;
let app: GuestApp | undefined;

function send(frame: Frame) {
  stdout.write(encodeFrame(frame));
}

function settle(result: CallResult): unknown {
  if (result.status === "done") return result.value;
  if (result.status === "pending") return { pending: result.actionId };
  throw Object.assign(new Error(result.message), { code: result.code });
}

function binding(name: string) {
  return new Proxy(Object.create(null), {
    get(_, method) {
      if (typeof method !== "string" || method === "then") return undefined;
      return (...args: JsonValue[]) => {
        const invocation = invocations.getStore();
        if (!invocation?.active) {
          const refused = Promise.reject(
            Object.assign(new Error("La llamada no pertenece a una invocación en curso."), { code: "no_invocation" }),
          );
          // A timer that drops this promise must not take the App down; an `await` still gets the error.
          refused.catch(() => {});
          return refused;
        }
        return new Promise((resolve, reject) => {
          const id = nextCall++;
          try {
            send({ type: "call", id, invocation: invocation.id, binding: name, method, args });
            pending.set(id, { resolve, reject });
          } catch {
            reject(Object.assign(new Error("Argumentos no válidos."), { code: "invalid_arguments" }));
          }
        });
      };
    },
  });
}

function callable(target: GuestApp, method: string): ((...args: JsonValue[]) => unknown) | undefined {
  if (method === "constructor" || method in Object.prototype) return undefined;
  const value = target[method];
  return typeof value === "function" ? (value as (...args: JsonValue[]) => unknown) : undefined;
}

/** Looks the method up and awaits its result inside the invocation, so a getter or a `then` that calls out is attributed. */
async function run(
  target: GuestApp | undefined,
  method: string,
  args: JsonValue[],
): Promise<CallResult | MethodNotFound> {
  const call = target && callable(target, method);
  if (!target || !call) return { status: "method_not_found" };
  return { status: "done", value: ((await call.apply(target, args)) ?? null) as JsonValue };
}

async function invoke(id: number, invocation: Invocation, method: string, args: JsonValue[]) {
  let result: CallResult | MethodNotFound;
  try {
    result = await invocations.run(invocation, () => run(app, method, args));
  } catch (error) {
    const code =
      typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : "app_error";
    const message = error instanceof Error ? error.message.slice(0, MAX_MESSAGE) : "La app falló.";
    result = { status: "error", code, message };
  }
  invocation.active = false;
  try {
    send({ type: "result", id, result });
  } catch {
    send({ type: "result", id, result: { status: "error", code: "invalid_result", message: "Resultado no válido." } });
  }
}

async function receive(frame: Frame) {
  if (frame.type === "hello" && !app) {
    const module = await import(pathToFileURL(join(APP_DIR, frame.entry)).href);
    const env = Object.freeze(Object.fromEntries(frame.bindings.map((name) => [name, binding(name)])));
    app = new module.default(env) as GuestApp;
    send({ type: "ready" });
  } else if (frame.type === "invoke" && app) {
    void invoke(frame.id, { id: frame.invocation, active: true }, frame.method, frame.args);
  } else if (frame.type === "result" && frame.result.status !== "method_not_found" && pending.has(frame.id)) {
    const call = pending.get(frame.id) as Pending;
    pending.delete(frame.id);
    try {
      call.resolve(settle(frame.result));
    } catch (error) {
      call.reject(error as Error);
    }
  } else {
    exit(2);
  }
}

const reader = new FrameReader();
stdin.on("data", (chunk: Buffer) => {
  try {
    for (const frame of reader.push(chunk)) receive(frame).catch(() => exit(3));
  } catch {
    exit(2);
  }
});
stdin.on("end", () => exit(0));
