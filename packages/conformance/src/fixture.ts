import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Kernel } from "../../kernel/src/kernel.ts";
import { Store } from "../../kernel/src/store.ts";
import type { Approval, BundleFile, JsonValue, OrgId, ProcessId, RuntimeDriver } from "../../protocol/src/index.ts";

/** The guest app of the runtime spike, read as it is: the suite runs it with no change to its logic. */
const SPIKE_APP = new URL("../../../spikes/runtime/harness/app/", import.meta.url);
export const spikeApp = ["server.js", "probes.js"].map((path) => ({
  path,
  bytes: new Uint8Array(readFileSync(new URL(path, SPIKE_APP))),
}));

export type MakeDriver = (options: { sandbox: boolean; workDir: string }) => RuntimeDriver;

/** A kernel with its own control database, one workspace, and the spike app uploaded once. */
export function session(makeDriver: MakeDriver, sandbox: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "agos-conformance-"));
  const workDir = join(dir, "runtime");
  mkdirSync(workDir);
  const store = new Store(join(dir, "control.sqlite"));
  const kernel = new Kernel(store, { container: () => makeDriver({ sandbox, workDir }) });
  const org = store.createOrg();
  const workspace = store.createWorkspace(org, "Conformidad");
  const bundle = store.uploadBundle(org, "server.js", spikeApp);
  const app = (name: string, methods = ["get", "put"], approval: Approval = "auto") => {
    const created = store.createApp(org, name, workspace.id, bundle.id, "container");
    const resource = store.createResource(org, workspace.id, "kv");
    const grant = store.createGrant(org, created.id, resource.id, "NOTES", methods, approval);
    return { app: created, grant };
  };
  return {
    dir,
    store,
    kernel,
    org,
    app,
    async close() {
      await kernel.shutdown();
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export const sqliteApp: BundleFile = {
  path: "sqlite-app.js",
  bytes: new Uint8Array(readFileSync(new URL("../sqlite-app.js", import.meta.url))),
};

export function sqliteFixture(store: Store, org: OrgId) {
  const workspace = store.createWorkspace(org, "Datos");
  const bundle = store.uploadBundle(org, sqliteApp.path, [sqliteApp]);
  const resource = store.createResource(org, workspace.id, "sqlite");
  return {
    app(name: string) {
      const app = store.createApp(org, name, workspace.id, bundle.id, "container");
      store.createGrant(org, app.id, resource.id, "DB", ["query", "exec"]);
      return app;
    },
  };
}

export function sqliteSession(makeDriver: MakeDriver) {
  const base = session(makeDriver, true);
  return {
    ...base,
    ...sqliteFixture(base.store, base.org),
    call: (process: ProcessId, method: string, sql: string, ...params: JsonValue[]) =>
      base.kernel.invoke(base.org, process, "sql", params.length ? [method, sql, params] : [method, sql]),
  };
}
