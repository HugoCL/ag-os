import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createContainerDriver } from "../../driver-container/src/driver.ts";
import { createIsolateDriver } from "../../driver-isolate/src/driver.ts";
import { Kernel } from "../../kernel/src/kernel.ts";
import { Store } from "../../kernel/src/store.ts";
import { hostileApp, spikeApp } from "./fixture.ts";
import type { Row } from "./suite.ts";

const run = promisify(execFile);

export async function runIsolateSuite(containerRuntime: string): Promise<Row[]> {
  const rows: Row[] = [];
  const check = (id: string, ok: boolean, detail = "") => rows.push({ id, verdict: ok ? "PASS" : "FAIL", detail });
  const guarded = (id: string, blocked: boolean, controlOpen: boolean, detail: string) =>
    rows.push({ id, verdict: !blocked ? "FAIL" : controlOpen ? "PASS" : "UNPROVEN", detail });

  const dir = mkdtempSync(join(tmpdir(), "agos-isolate-suite-"));
  const containerDir = join(dir, "container");
  const isolateDir = join(dir, "isolate");
  mkdirSync(containerDir);
  mkdirSync(isolateDir);
  const store = new Store(join(dir, "control.sqlite"));
  const kernel = new Kernel(
    store,
    {
      container: () => createContainerDriver({ runtime: containerRuntime, workDir: containerDir, sandbox: true }),
      isolate: () => createIsolateDriver({ runtime: containerRuntime, workDir: isolateDir, sandbox: true }),
    },
    { limits: { invokeMs: 1200 } },
  );

  try {
    const org = store.createOrg();
    const ws1 = store.createWorkspace(org, "Workspace Uno");
    const ws2 = store.createWorkspace(org, "Workspace Dos");
    const bundle = store.uploadBundle(org, "server.js", spikeApp);
    const hostileBundle = store.uploadBundle(org, "hostile.js", hostileApp);

    // 1. Same bundle runs unchanged on both container and isolate runtimes.
    const containerApp = store.createApp(org, "Notas Contenedor", ws1.id, bundle.id, "container");
    const containerKv = store.createResource(org, ws1.id, "kv");
    store.createGrant(org, containerApp.id, containerKv.id, "NOTES", ["get", "put"]);

    const isoAppA = store.createApp(org, "Notas Isolate A", ws1.id, bundle.id, "isolate");
    const isoKvA = store.createResource(org, ws1.id, "kv");
    store.createGrant(org, isoAppA.id, isoKvA.id, "NOTES", ["get", "put"]);

    const isoAppB = store.createApp(org, "Notas Isolate B", ws1.id, bundle.id, "isolate");
    const isoKvB = store.createResource(org, ws1.id, "kv");
    store.createGrant(org, isoAppB.id, isoKvB.id, "NOTES", ["get", "put"]);

    const isoAppWs2 = store.createApp(org, "Notas Isolate WS2", ws2.id, bundle.id, "isolate");
    const isoKvWs2 = store.createResource(org, ws2.id, "kv");
    store.createGrant(org, isoAppWs2.id, isoKvWs2.id, "NOTES", ["get", "put"]);

    const pContainer = await kernel.startApp(org, containerApp.id);
    const pIsoA = await kernel.startApp(org, isoAppA.id);
    const pIsoB = await kernel.startApp(org, isoAppB.id);
    const pIsoWs2 = await kernel.startApp(org, isoAppWs2.id);

    const cPut = await kernel.invoke(org, pContainer.id, "putNote", ["k", "from-container"]);
    const cGet = await kernel.invoke(org, pContainer.id, "getNote", ["k"]);
    const iPut = await kernel.invoke(org, pIsoA.id, "putNote", ["k", "from-isolate"]);
    const iGet = await kernel.invoke(org, pIsoA.id, "getNote", ["k"]);
    const bGet = await kernel.invoke(org, pIsoB.id, "getNote", ["k"]);
    check(
      "isolate same-bundle-both-runtimes",
      cPut === true && cGet === "from-container" && iPut === true && iGet === "from-isolate" && bGet === null,
      `container=${String(cGet)} isolateA=${String(iGet)} isolateB=${String(bGet)}`,
    );

    // 2. One workerd process (boundary container) per workspace; different workspaces use different processes.
    const ws1Containers = (await run("docker", ["ps", "-q", "--filter", `label=agos.workspace=${ws1.id}`])).stdout
      .trim()
      .split("\n")
      .filter(Boolean);
    const ws2Containers = (await run("docker", ["ps", "-q", "--filter", `label=agos.workspace=${ws2.id}`])).stdout
      .trim()
      .split("\n")
      .filter(Boolean);
    check(
      "isolate one-workerd-per-workspace",
      ws1Containers.length === 1 && ws2Containers.length === 1 && ws1Containers[0] !== ws2Containers[0],
      `ws1=[${ws1Containers.join(",")}] ws2=[${ws2Containers.join(",")}]`,
    );

    // 3. Process identity comes from supervisor binding, not app-controlled arguments.
    await kernel.invoke(org, pIsoB.id, "putNote", ["k", JSON.stringify({ processId: pIsoA.id, binding: "NOTES" })]);
    const aStill = await kernel.invoke(org, pIsoA.id, "getNote", ["k"]);
    const bAudited = store
      .listAudit(org)
      .some((event) => event.kind === "capability.call" && event.subjectId === pIsoB.id);
    check(
      "isolate process-identity-from-binding",
      aStill === "from-isolate" && bAudited,
      `alpha=${String(aStill)} betaAudited=${bAudited}`,
    );

    // 4. Local process without token is refused on both supervisor and kernel sockets inside the boundary.
    const cid = ws1Containers[0] as string;
    const probeScript = `
      const http = require("node:http");
      const req = (socketPath, headers = {}) => new Promise((resolve) => {
        const r = http.request({ socketPath, path: "/ping", method: "GET", headers }, (res) => {
          res.resume();
          resolve(res.statusCode);
        });
        r.on("error", (err) => resolve(err.code || err.message));
        r.end();
      });
      Promise.all([
        req("/tmp/s.sock"),
        req("/tmp/s.sock", { "x-agos-token": "wrong-token" }),
        req("/tmp/k.sock"),
        req("/tmp/k.sock", { "x-agos-token": "wrong-token" }),
      ]).then((codes) => console.log(JSON.stringify(codes)));
    `;
    const authOut = (await run("docker", ["exec", cid, "node", "-e", probeScript])).stdout.trim();
    const codes = JSON.parse(authOut) as number[];
    const authControl = (await kernel.invoke(org, pIsoA.id, "ping", [])) === "pong";
    guarded(
      "isolate supervisor-and-kernel-auth",
      codes.every((code) => code === 401),
      authControl,
      `unauth/wrong codes=${authOut} | authenticated ping=${authControl}`,
    );

    // 5. Timeout restarts the workspace workerd; timed-out app is stopped while sibling in same workspace still works.
    const hangerApp = store.createApp(org, "Colgado", ws1.id, hostileBundle.id, "isolate");
    const pHang = await kernel.startApp(org, hangerApp.id);
    let hangRejected = false;
    try {
      await kernel.invoke(org, pHang.id, "hang", []);
    } catch {
      hangRejected = true;
    }
    let afterTimeoutRejected = false;
    try {
      await kernel.invoke(org, pHang.id, "ping", []);
    } catch {
      afterTimeoutRejected = true;
    }
    const siblingAfterRestart = await kernel.invoke(org, pIsoA.id, "getNote", ["k"]);
    const ws2AfterRestart = await kernel.invoke(org, pIsoWs2.id, "ping", []);
    check(
      "isolate workspace-restart-preserves-siblings",
      hangRejected && afterTimeoutRejected && siblingAfterRestart === "from-isolate" && ws2AfterRestart === "pong",
      `hangRejected=${hangRejected} afterTimeoutRejected=${afterTimeoutRejected} sibling=${String(siblingAfterRestart)} ws2=${String(ws2AfterRestart)}`,
    );
  } finally {
    await kernel.shutdown();
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }

  return rows;
}
