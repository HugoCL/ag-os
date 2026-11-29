import { RpcSession, RpcTarget } from "capnweb";
import { stdioTransport } from "./transport.mjs";

let app;

class Guest extends RpcTarget {
  async invoke(method, args) {
    if (typeof app[method] !== "function") throw new Error(`no method ${method}`);
    return await app[method](...args);
  }
}

const session = new RpcSession(stdioTransport(process.stdin, process.stdout), new Guest());
const kernel = session.getRemoteMain();

const { entry, bindings: names } = await kernel.hello();
const App = (await import(`/app/${entry}`)).default;
const env = {};
for (const name of names) {
  env[name] = new Proxy(Object.create(null), {
    get: (_target, method) => (typeof method === "symbol" || method === "then" ? undefined : (...args) => kernel.call(name, method, args)),
  });
}
app = new App(env);
await kernel.ready();
