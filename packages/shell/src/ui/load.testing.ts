import { after } from "node:test";
import { createServer } from "vite";

/** Loads a `.tsx` file from `ui/` the way the Shell's build does, so a test can render the real component. */
export async function loadUi<T>(file: string): Promise<T> {
  const server = await createServer({
    root: import.meta.dirname,
    configFile: false,
    logLevel: "error",
    appType: "custom",
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true },
  });
  after(() => server.close());
  return (await server.ssrLoadModule(`/${file}`)) as T;
}
