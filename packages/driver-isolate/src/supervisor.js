// Runs inside workerd as the trusted supervisor for one workspace.
import { WorkerEntrypoint } from "cloudflare:workers";

const MAX_MESSAGE = 1000;
const encoder = new TextEncoder();

function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  if (left.byteLength !== right.byteLength || left.byteLength === 0) return false;
  let diff = 0;
  for (let i = 0; i < left.byteLength; i++) diff |= left[i] ^ right[i];
  return diff === 0;
}

export class Capability extends WorkerEntrypoint {
  async call(method, args) {
    // Identity comes only from this.ctx.props bound by the supervisor, never from arguments the app controls.
    const { processId, binding } = this.ctx.props;
    const response = await this.env.KERNEL.fetch("http://kernel/call", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-agos-token": this.env.KERNEL_TOKEN,
      },
      body: JSON.stringify({ processId, binding, method, args }),
    });
    const body = await response.json();
    if (!response.ok) {
      throw Object.assign(new Error(body.message ?? "Error interno."), { code: body.code ?? "internal" });
    }
    if (body.status === "done") return body.value;
    if (body.status === "pending") return { pending: body.actionId };
    throw Object.assign(new Error(body.message ?? "Error interno."), { code: body.code ?? "internal" });
  }
}

function entryModule(entry, bindings) {
  return `
import { WorkerEntrypoint } from "cloudflare:workers";
import App from ${JSON.stringify(`./${entry}`)};

const MAX_MESSAGE = ${MAX_MESSAGE};
const names = ${JSON.stringify(bindings)};
let current;
let app;

function capability(name) {
  return new Proxy(Object.create(null), {
    get(_target, method) {
      if (typeof method !== "string" || method === "then") return undefined;
      return (...args) => current[name].call(method, args);
    },
  });
}

function callable(target, method) {
  if (method === "constructor" || method in Object.prototype) return undefined;
  const value = target[method];
  return typeof value === "function" ? value : undefined;
}

function ensureApp(env) {
  current = env;
  if (!app) {
    const frozenEnv = Object.freeze(Object.fromEntries(names.map((name) => [name, capability(name)])));
    app = new App(frozenEnv);
  }
  return app;
}

export default class extends WorkerEntrypoint {
  async __loaded() {
    try {
      ensureApp(this.env);
      return { status: "done", value: true };
    } catch (error) {
      const code = typeof error?.code === "string" ? error.code : "start_failed";
      const message = error instanceof Error ? error.message.slice(0, MAX_MESSAGE) : "La app no pudo iniciar.";
      return { status: "error", code, message };
    }
  }

  async invoke(method, args) {
    try {
      const target = ensureApp(this.env);
      const run = callable(target, method);
      if (!run) throw Object.assign(new Error("Método desconocido."), { code: "unknown_method" });
      const value = (await run.apply(target, args)) ?? null;
      return { status: "done", value };
    } catch (error) {
      const code = typeof error?.code === "string" ? error.code : "app_error";
      const message = error instanceof Error ? error.message.slice(0, MAX_MESSAGE) : "La app falló.";
      return { status: "error", code, message };
    }
  }
}
`;
}

export default {
  async fetch(request, env, ctx) {
    if (!timingSafeEqual(request.headers.get("x-agos-token"), env.AUTH_TOKEN)) {
      return Response.json({ status: "error", code: "unauthorized", message: "No autorizado." }, { status: 401 });
    }
    const [, action, processId] = new URL(request.url).pathname.split("/");
    if (action === "ping") return Response.json({ ok: true });
    if (!processId) {
      return Response.json({ status: "error", code: "bad_request", message: "Falta processId." }, { status: 400 });
    }
    const worker = env.LOADER.get(processId, async () => {
      const response = await env.KERNEL.fetch(`http://kernel/spec/${processId}`, {
        headers: { "x-agos-token": env.KERNEL_TOKEN },
      });
      if (!response.ok) throw new Error(`no spec for ${processId}`);
      const { files, entry, bindings, control } = await response.json();
      const modules = {};
      for (const [name, source] of Object.entries(files)) {
        modules[name] = name.endsWith(".json") ? { json: JSON.parse(source) } : { js: source };
      }
      modules["__agos_entry.js"] = { js: entryModule(entry, bindings) };
      return {
        compatibilityDate: "2026-06-01",
        compatibilityFlags: ["nodejs_compat"],
        mainModule: "__agos_entry.js",
        modules,
        env: Object.fromEntries(
          bindings.map((binding) => [binding, ctx.exports.Capability({ props: { processId, binding } })]),
        ),
        globalOutbound: control && env.NET ? env.NET : null,
      };
    });
    let entrypoint;
    try {
      entrypoint = worker.getEntrypoint();
      if (action === "load") return Response.json(await entrypoint.__loaded());
      if (action === "invoke") {
        const { method, args } = await request.json();
        return Response.json(await entrypoint.invoke(method, args));
      }
      return Response.json({ status: "error", code: "bad_request", message: "Acción desconocida." }, { status: 400 });
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, MAX_MESSAGE) : "La app falló.";
      return Response.json({ status: "error", code: "app_error", message });
    } finally {
      entrypoint?.[Symbol.dispose]?.();
      worker?.[Symbol.dispose]?.();
    }
  },
};
