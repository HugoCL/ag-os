import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Kernel, type KernelOptions } from "../../kernel/src/kernel.ts";
import { Store, type StoreOptions } from "../../kernel/src/store.ts";
import type {
  Approval,
  BundleFile,
  JsonValue,
  OrgId,
  ProcessId,
  Runtime,
  RuntimeDriver,
} from "../../protocol/src/index.ts";
import { hostileApp } from "./hostile.ts";

/** The guest app of the runtime spike, read as it is: the suite runs it with no change to its logic. */
const SPIKE_APP = new URL("../../../spikes/runtime/harness/app/", import.meta.url);
export const spikeApp = ["server.js", "probes.js"].map((path) => ({
  path,
  bytes: new Uint8Array(readFileSync(new URL(path, SPIKE_APP))),
}));

export { hostileApp };

export type MakeDriver = (options: { sandbox: boolean; workDir: string }) => RuntimeDriver;

/** A kernel with its own control database, one workspace, and the spike app uploaded once. */
export function session(
  makeDriver: MakeDriver,
  sandbox: boolean,
  options: { runtime?: Runtime; storeOptions?: StoreOptions; kernelOptions?: KernelOptions } = {},
) {
  const runtime = options.runtime ?? "container";
  const dir = mkdtempSync(join(tmpdir(), "agos-conformance-"));
  const workDir = join(dir, "runtime");
  mkdirSync(workDir);
  const store = new Store(join(dir, "control.sqlite"), options.storeOptions);
  const kernel = new Kernel(store, { [runtime]: () => makeDriver({ sandbox, workDir }) }, options.kernelOptions);
  const org = store.createOrg();
  const workspace = store.createWorkspace(org, "Conformidad");
  const bundle = store.uploadBundle(org, "server.js", spikeApp);
  const hostileBundle = store.uploadBundle(org, "hostile.js", hostileApp);
  const app = (
    name: string,
    methods = ["get", "put"],
    files?: { entry: string; files: BundleFile[] },
    approval?: Approval,
  ) => {
    const bundleId = files ? store.uploadBundle(org, files.entry, files.files).id : bundle.id;
    const created = store.createApp(org, name, workspace.id, bundleId, runtime);
    const resource = store.createResource(org, workspace.id, "kv");
    const grant = store.createGrant(org, created.id, resource.id, "NOTES", methods, approval);
    return { app: created, grant, resource };
  };
  const hostile = (name: string, methods = ["get", "put"]) => {
    const created = store.createApp(org, name, workspace.id, hostileBundle.id, runtime);
    const resource = store.createResource(org, workspace.id, "kv");
    const grant = store.createGrant(org, created.id, resource.id, "NOTES", methods);
    return { app: created, grant, resource };
  };
  return {
    dir,
    workDir,
    runtime,
    store,
    kernel,
    org,
    workspace,
    bundle,
    hostileBundle,
    app,
    hostile,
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

export function sqliteFixture(store: Store, org: OrgId, runtime: Runtime = "container") {
  const workspace = store.createWorkspace(org, "Datos");
  const bundle = store.uploadBundle(org, sqliteApp.path, [sqliteApp]);
  const resource = store.createResource(org, workspace.id, "sqlite");
  return {
    app(name: string) {
      const app = store.createApp(org, name, workspace.id, bundle.id, runtime);
      store.createGrant(org, app.id, resource.id, "DB", ["query", "exec"]);
      return app;
    },
  };
}

export function sqliteSession(
  makeDriver: MakeDriver,
  options: { runtime?: Runtime; storeOptions?: StoreOptions; kernelOptions?: KernelOptions } = {},
) {
  const runtime = options.runtime ?? "container";
  const base = session(makeDriver, true, options);
  return {
    ...base,
    ...sqliteFixture(base.store, base.org, runtime),
    call: (process: ProcessId, method: string, sql: string, ...params: JsonValue[]) =>
      base.kernel.invoke(base.org, process, "sql", params.length ? [method, sql, params] : [method, sql]),
  };
}
