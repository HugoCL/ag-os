// Throwaway. The supervisor of spikes/runtime plus two things that the experiments need:
// a spec may carry Worker Loader `limits`, and /introspect lists what the loader and a stub offer.
import { WorkerEntrypoint } from "cloudflare:workers";

export class Capability extends WorkerEntrypoint {
  async call(method, args) {
    const { processId, binding } = this.ctx.props;
    const response = await this.env.KERNEL.fetch("http://kernel/call", {
      method: "POST",
      body: JSON.stringify({ processId, binding, method, args }),
    });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error);
    return body.result;
  }
}

function entryModule(entry, bindings) {
  return `
import { WorkerEntrypoint } from "cloudflare:workers";
import App from ${JSON.stringify(`./${entry}`)};

const names = ${JSON.stringify(bindings)};
let current;
let app;

function capability(name) {
  return new Proxy(Object.create(null), {
    get: (_target, method) =>
      typeof method === "symbol" || method === "then" ? undefined : (...args) => current[name].call(method, args),
  });
}

export default class extends WorkerEntrypoint {
  async __loaded() {
    return true;
  }
  async invoke(method, args) {
    current = this.env;
    if (!app) app = new App(Object.fromEntries(names.map((name) => [name, capability(name)])));
    if (typeof app[method] !== "function") throw new Error("no method " + method);
    return await app[method](...args);
  }
}
`;
}

export default {
  async fetch(request, env, ctx) {
    const [, action, processId] = new URL(request.url).pathname.split("/");
    if (action === "ping") return new Response("ok");
    const worker = env.LOADER.get(processId, async () => {
      const response = await env.KERNEL.fetch(`http://kernel/spec/${processId}`);
      if (!response.ok) throw new Error(`no spec for ${processId}`);
      const { files, entry, bindings, control, limits } = await response.json();
      const modules = { "__agos_entry.js": { js: entryModule(entry, bindings) } };
      for (const [name, source] of Object.entries(files)) modules[name] = { js: source };
      return {
        compatibilityDate: "2026-06-01",
        compatibilityFlags: ["nodejs_compat"],
        mainModule: "__agos_entry.js",
        modules,
        env: Object.fromEntries(
          bindings.map((binding) => [binding, ctx.exports.Capability({ props: { processId, binding } })]),
        ),
        globalOutbound: control ? env.NET : null,
        ...(limits ? { limits } : {}),
      };
    });
    if (action === "introspect") {
      const own = (value) => Object.getOwnPropertyNames(Object.getPrototypeOf(value));
      return Response.json({ result: { loader: own(env.LOADER), stub: own(worker) } });
    }
    try {
      const entrypoint = worker.getEntrypoint();
      if (action === "load") return Response.json({ result: await entrypoint.__loaded() });
      const { method, args } = await request.json();
      return Response.json({ result: await entrypoint.invoke(method, args) });
    } catch (error) {
      return Response.json({ error: String(error?.message ?? error) }, { status: 500 });
    }
  },
};
