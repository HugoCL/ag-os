import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Kernel, type KernelOptions } from "../../kernel/src/kernel.ts";
import { Store, type StoreOptions } from "../../kernel/src/store.ts";
import type { BundleFile, RuntimeDriver } from "../../protocol/src/index.ts";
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
  options: { storeOptions?: StoreOptions; kernelOptions?: KernelOptions } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "agos-conformance-"));
  const workDir = join(dir, "runtime");
  mkdirSync(workDir);
  const store = new Store(join(dir, "control.sqlite"), options.storeOptions);
  const kernel = new Kernel(store, { container: () => makeDriver({ sandbox, workDir }) }, options.kernelOptions);
  const org = store.createOrg();
  const workspace = store.createWorkspace(org, "Conformidad");
  const bundle = store.uploadBundle(org, "server.js", spikeApp);
  const hostileBundle = store.uploadBundle(org, "hostile.js", hostileApp);
  const app = (name: string, methods = ["get", "put"], files?: { entry: string; files: BundleFile[] }) => {
    const bundleId = files ? store.uploadBundle(org, files.entry, files.files).id : bundle.id;
    const created = store.createApp(org, name, workspace.id, bundleId, "container");
    const resource = store.createResource(org, workspace.id, "kv");
    const grant = store.createGrant(org, created.id, resource.id, "NOTES", methods);
    return { app: created, grant, resource };
  };
  const hostile = (name: string, methods = ["get", "put"]) => {
    const created = store.createApp(org, name, workspace.id, hostileBundle.id, "container");
    const resource = store.createResource(org, workspace.id, "kv");
    const grant = store.createGrant(org, created.id, resource.id, "NOTES", methods);
    return { app: created, grant, resource };
  };
  return {
    dir,
    workDir,
    store,
    kernel,
    org,
    workspace,
    app,
    hostile,
    async close() {
      await kernel.shutdown();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
