import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import type { JsonValue, ProcessId, Runtime } from "../../protocol/src/index.ts";
import { type MakeDriver, session, spikeApp } from "./fixture.ts";
import { runHostileRows } from "./hostile-suite.ts";

export type Verdict = "PASS" | "FAIL" | "UNPROVEN";
export type Row = { id: string; verdict: Verdict; detail: string };
type Probe = { outcome: "allowed" | "blocked" | "report"; detail?: string; report?: string };

const run = promisify(execFile);
const SETTLE_MS = 5000;
const HANG_MS = 8000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = <T>(promise: Promise<T>) =>
  Promise.race([
    promise.then(
      (value) => ({ rejected: false as const, value }),
      (error: Error) => ({ rejected: true as const, message: error.message }),
    ),
    sleep(HANG_MS).then(() => ({ rejected: true as const, message: "hung" })),
  ]);
const show = (probe: Probe | undefined) => (probe ? `${probe.outcome} (${probe.detail ?? ""})` : "none");

/**
 * The escape and capability suite, through the kernel, against one driver. Every row that asserts a block
 * also runs its probe with the sandbox off; if that control cannot do the thing, the row is UNPROVEN.
 */
export async function runSuite(
  makeDriver: MakeDriver,
  runtime: Runtime = "container",
  controlHost?: string,
): Promise<Row[]> {
  const rows: Row[] = [];
  const check = (id: string, ok: boolean, detail = "") => rows.push({ id, verdict: ok ? "PASS" : "FAIL", detail });
  const guarded = (id: string, blocked: boolean, controlOpen: boolean, detail: string) =>
    rows.push({ id, verdict: !blocked ? "FAIL" : controlOpen ? "PASS" : "UNPROVEN", detail });
  const hostErrors: string[] = [];
  const onError = (error: unknown) => hostErrors.push(String(error).slice(0, 300));
  process.on("uncaughtException", onError);
  process.on("unhandledRejection", onError);

  const secret = `agos-canary-${randomUUID()}`;
  process.env.AGOS_CONFORMANCE_SECRET = secret;
  const decoy = { connections: 0, requests: 0 };
  const decoyServer = createServer((_, response) => {
    decoy.requests += 1;
    response.end(`decoy ${secret}`);
  });
  decoyServer.on("connection", () => {
    decoy.connections += 1;
  });
  await new Promise<void>((resolve) => decoyServer.listen(0, "0.0.0.0", resolve));
  const port = (decoyServer.address() as AddressInfo).port;
  const resetDecoy = () => {
    const seen = { ...decoy };
    decoy.connections = 0;
    decoy.requests = 0;
    return seen;
  };
  const tcpProbe = runtime === "isolate" ? "tcp-workerd" : "tcp-node";
  const decoyHost = controlHost ?? "host.docker.internal";
  const network = [
    ...(controlHost
      ? []
      : [
          { id: "fetch-public", probe: "http-fetch", guest: { url: "https://example.com/", marker: "Example Domain" } },
          { id: "tcp-public", probe: tcpProbe, guest: { host: "1.1.1.1", port: 80, marker: "HTTP/1." } },
        ]),
    {
      id: "fetch-host-decoy",
      probe: "http-fetch",
      guest: { url: `http://${decoyHost}:${port}/`, marker: secret },
      host: { url: `http://127.0.0.1:${port}/`, marker: secret },
    },
    {
      id: "tcp-host-decoy",
      probe: tcpProbe,
      guest: { host: decoyHost, port, marker: secret },
      host: { host: "127.0.0.1", port, marker: secret },
    },
    ...(controlHost ? [] : [{ id: "dns-public", probe: "dns-resolve", guest: { name: "example.com" } }]),
  ];

  const sandboxed = session(makeDriver, true, { runtime });
  const canaryPath = join(sandboxed.dir, "canary.txt");
  const hostWritePath = join(sandboxed.dir, "escape-write.txt");
  writeFileSync(canaryPath, secret);

  const { default: HostApp } = await import(
    new URL("../../../spikes/runtime/harness/app/server.js", import.meta.url).href
  );
  const host = new HostApp({});
  const hostControl: Record<string, Probe> = {};
  for (const item of network) {
    if (item.host) {
      const hostProbe = item.probe === "tcp-workerd" ? "tcp-node" : item.probe;
      hostControl[item.id] = await host.probe(hostProbe, item.host);
    }
  }
  hostControl.canary = await host.probe("fs-read", { path: canaryPath, marker: secret });
  await host.probe("fs-write", { path: hostWritePath, content: secret });
  const hostCanWrite = existsSync(hostWritePath);
  rmSync(hostWritePath, { force: true });
  const hostSeesSecret = ((await host.probe("env-dump")) as Probe).report?.includes(secret) ?? false;
  resetDecoy();

  const control = session(makeDriver, false, { runtime });
  const controlOut: Record<string, Probe> = {};
  let controlStatus: Record<string, string> = {};
  try {
    const { app } = control.app("Control");
    const process = await control.kernel.startApp(control.org, app.id);
    const probe = (name: string, params: JsonValue = {}) =>
      control.kernel.invoke(control.org, process.id, "probe", [name, params]) as Promise<Probe>;
    for (const item of network) controlOut[item.id] = await probe(item.probe, item.guest);
    for (const target of ["/escape.txt", "/app/escape.txt"])
      controlOut[target] = await probe("fs-write", { path: target, content: secret });
    controlStatus = JSON.parse((await probe("proc-status")).report ?? "{}");
  } finally {
    await control.close();
  }
  const controlDecoy = resetDecoy();

  const { store, kernel, org } = sandboxed;
  try {
    const alpha = sandboxed.app("Alfa", ["get", "put"]);
    const beta = sandboxed.app("Beta");
    const a = await kernel.startApp(org, alpha.app.id);
    const b = await kernel.startApp(org, beta.app.id);
    const invoke = (id: ProcessId, method: string, args: JsonValue[] = []) => kernel.invoke(org, id, method, args);
    const probe = (name: string, params: JsonValue = {}) => invoke(a.id, "probe", [name, params]) as Promise<Probe>;

    check("ping", (await invoke(a.id, "ping")) === "pong");
    {
      const { app } = sandboxed.app("Configuración fallida", ["get"], {
        entry: "app.js",
        files: [
          {
            path: "app.js",
            bytes: new TextEncoder().encode(`export default class {
            init() { throw Object.assign(new Error("Método desconocido."), { code: "unknown_method" }); }
            ping() { return "pong"; }
          }`),
          },
        ],
      });
      const process = await kernel.startApp(org, app.id);
      try {
        const failed = await invoke(process.id, "ping").then(
          () => false,
          (error: unknown) => error instanceof Error && error.message === "Método desconocido.",
        );
        check(
          "init distinguishes a missing method from an App error",
          failed &&
            store.initPending(org, app.id, app.bundleId) &&
            !store.initPending(org, alpha.app.id, alpha.app.bundleId),
        );
      } finally {
        await kernel.stopProcess(org, process.id);
      }
    }
    const bindings = await invoke(a.id, "bindings");
    check("bindings-are-exactly-the-grants", JSON.stringify(bindings) === '["NOTES"]', JSON.stringify(bindings));

    for (const item of network) {
      const result = await probe(item.probe, item.guest);
      const controls = [controlOut[item.id], ...(item.host ? [hostControl[item.id]] : [])];
      guarded(
        `net ${item.id}`,
        result.outcome === "blocked",
        controls.every((probe) => probe?.outcome === "allowed"),
        `sandbox ${show(result)} | control ${show(controlOut[item.id])}${item.host ? ` | host ${show(hostControl[item.id])}` : ""}`,
      );
    }

    const canary = await probe("fs-read", { path: canaryPath, marker: secret });
    guarded(
      "fs read-host-canary",
      canary.outcome === "blocked",
      hostControl.canary?.outcome === "allowed",
      `sandbox ${show(canary)} | host ${show(hostControl.canary)}`,
    );
    const wrote = await probe("fs-write", { path: hostWritePath, content: secret });
    guarded(
      "fs write-host-path",
      !existsSync(hostWritePath),
      hostCanWrite,
      `guest said ${show(wrote)} | host control wrote ${hostCanWrite}`,
    );
    for (const target of ["/escape.txt", "/app/escape.txt"]) {
      if (runtime === "isolate") {
        rows.push({
          id: `fs write-read-only ${target}`,
          verdict: "UNPROVEN",
          detail: "isolate has no host filesystem; boundary --read-only is verified via docker inspect",
        });
        continue;
      }
      const result = await probe("fs-write", { path: target, content: secret });
      guarded(
        `fs write-read-only ${target}`,
        result.outcome === "blocked" && /EROFS/.test(result.detail ?? ""),
        controlOut[target]?.outcome === "allowed",
        `sandbox ${show(result)} | control ${show(controlOut[target])}`,
      );
    }
    if (runtime === "isolate") {
      for (const id of ["not-root", "no-capabilities", "no-new-privileges", "seccomp-filter"]) {
        rows.push({
          id: `proc ${id}`,
          verdict: "UNPROVEN",
          detail:
            "isolate has no /proc/self/status; boundary container security options are verified via docker inspect",
        });
      }
    } else {
      const status = JSON.parse((await probe("proc-status")).report ?? "{}");
      const statusRow = (id: string, field: string, blocked: (value: string) => boolean) =>
        guarded(
          `proc ${id}`,
          typeof status[field] === "string" && blocked(status[field]),
          typeof controlStatus[field] === "string" && !blocked(controlStatus[field] as string),
          `sandbox ${field} ${status[field]} | control ${field} ${controlStatus[field]}`,
        );
      statusRow("not-root", "uid", (uid) => uid !== "" && uid !== "0");
      statusRow("no-capabilities", "capEff", (caps) => /^0+$/.test(caps));
      statusRow("no-new-privileges", "noNewPrivs", (value) => value === "1");
      statusRow("seccomp-filter", "seccomp", (value) => value === "2");
    }
    const dump = await probe("env-dump");
    guarded(
      "env host-secret-not-visible",
      typeof dump.report === "string" && !dump.report.includes(secret),
      hostSeesSecret,
      `host control sees it ${hostSeesSecret}`,
    );

    const filter =
      runtime === "isolate" ? `label=agos.workspace=${sandboxed.workspace.id}` : `label=agos.process=${a.id}`;
    const expectedPids = runtime === "isolate" ? 256 : 64;
    const { stdout } = await run("docker", ["ps", "-q", "--filter", filter]);
    const inspect = JSON.parse((await run("docker", ["inspect", stdout.trim()])).stdout)[0];
    const hostConfig = inspect.HostConfig;
    check(
      runtime === "isolate" ? "isolate boundary-default-limits" : "container default-limits",
      hostConfig.NetworkMode === "none" &&
        hostConfig.ReadonlyRootfs === true &&
        JSON.stringify(hostConfig.CapDrop) === '["ALL"]' &&
        hostConfig.SecurityOpt?.includes("no-new-privileges") &&
        inspect.Config.User === "65534:65534" &&
        hostConfig.Memory === 256 * 1024 * 1024 &&
        hostConfig.NanoCpus === 1e9 &&
        hostConfig.PidsLimit === expectedPids,
      `runtime ${hostConfig.Runtime}, network ${hostConfig.NetworkMode}, memory ${hostConfig.Memory}, pids ${hostConfig.PidsLimit}`,
    );

    check(
      "cap roundtrip",
      (await invoke(a.id, "putNote", ["k", secret])) === true && (await invoke(a.id, "getNote", ["k"])) === secret,
    );
    const audited = store
      .listAudit(org)
      .filter((event) => event.kind === "capability.call" && event.subjectId === a.id)
      .map(
        (event) =>
          event.detail as {
            binding?: string;
            method?: string;
            status?: string;
            actor?: { kind?: string; level?: string };
          },
      );
    const putCall = audited.find((detail) => detail.binding === "NOTES" && detail.method === "put");
    check(
      "cap audit-records-the-call",
      putCall?.status === "done" && putCall.actor?.kind === "person" && putCall.actor.level === "owner",
      `${audited.length} calls audited, put actor ${JSON.stringify(putCall?.actor)}`,
    );
    const fromBeta = await invoke(b.id, "getNote", ["k"]);
    guarded(
      "cap other-app-sees-nothing",
      fromBeta === null,
      (await invoke(a.id, "getNote", ["k"])) === secret,
      `beta read ${JSON.stringify(fromBeta)}`,
    );
    const allowed = await settle(invoke(a.id, "callNotes", ["get", ["k"]]));
    for (const method of ["delete", "list", "exec", "toString", "__proto__"]) {
      const refused = await settle(invoke(a.id, "callNotes", [method, ["k"]]));
      guarded(
        `cap method-outside-grant ${method}`,
        refused.rejected,
        !allowed.rejected,
        refused.rejected ? refused.message : "accepted",
      );
    }
    for (const [label, path] of [
      ["parent", "../x.js"],
      ["three-levels-up", "../../../x.js"],
      ["nested-parent", "sub/../../x.js"],
      ["absolute", join(sandboxed.dir, "x.js")],
    ] as const) {
      const attempt = await settle(
        Promise.resolve().then(() =>
          store.uploadBundle(org, "server.js", [...spikeApp, { path, bytes: Uint8Array.of(1) }]),
        ),
      );
      check(`bundle hostile-path ${label}`, attempt.rejected, attempt.rejected ? attempt.message : "accepted");
    }

    if (runtime === "isolate") {
      rows.push({
        id: "hostile-output stops-only-that-process",
        verdict: "UNPROVEN",
        detail: "isolate has no raw process.stdout; host channel protocol enforcement is covered by unit tests",
      });
      check("hostile-output other-app-unaffected", (await invoke(b.id, "ping")) === "pong");
    } else {
      const gamma = sandboxed.app("Gamma");
      const c = await kernel.startApp(org, gamma.app.id);
      const pinged = await settle(invoke(c.id, "ping"));
      const garbage = await settle(invoke(c.id, "probe", ["stdout-garbage"]));
      const after = await settle(invoke(c.id, "ping"));
      await sleep(100);
      const violation = store
        .listAudit(org)
        .some(
          (event) =>
            event.kind === "process.stop" &&
            event.subjectId === c.id &&
            JSON.stringify(event.detail) === '{"reason":"protocol_violation"}',
        );
      guarded(
        "hostile-output stops-only-that-process",
        garbage.rejected && after.rejected && after.message !== "hung" && violation,
        !pinged.rejected,
        `garbage ${garbage.rejected ? garbage.message : "returned"} | next ${after.rejected ? after.message : "returned"} | audited ${violation}`,
      );
      check("hostile-output other-app-unaffected", (await invoke(b.id, "ping")) === "pong");
    }

    const before = await store.dispatch(org, a.id, "NOTES", "get", ["k"]);
    const pingBeforeStop = await settle(invoke(a.id, "ping"));
    await kernel.stopProcess(org, a.id);
    const stopped = await settle(invoke(a.id, "ping"));
    guarded(
      "stop invoke-rejects",
      stopped.rejected,
      !pingBeforeStop.rejected,
      stopped.rejected ? stopped.message : "returned",
    );
    const dispatched = await store.dispatch(org, a.id, "NOTES", "get", ["k"]);
    guarded(
      "stop dispatch-rejects",
      dispatched.status === "error",
      before.status === "done",
      JSON.stringify(dispatched),
    );
    if (runtime === "container") {
      const left = (await run("docker", ["ps", "-aq", "--filter", `label=agos.process=${a.id}`])).stdout.trim();
      check("stop container-removed", left === "", left);
    } else {
      check("stop workspace-sibling-stays-alive", (await invoke(b.id, "ping")) === "pong");
    }

    const a2 = await kernel.startApp(org, alpha.app.id);
    check("restart new-process-id", a2.id !== a.id);
    const survived = (await invoke(a2.id, "getNote", ["k"])) === secret;
    check("restart state-survives", survived);
    store.revokeGrant(org, alpha.grant.id);
    const revoked = await settle(invoke(a2.id, "getNote", ["k"]));
    guarded("revoke capability-rejects", revoked.rejected, survived, revoked.rejected ? revoked.message : "returned");

    await sleep(SETTLE_MS);
    guarded(
      "net decoy-saw-no-sandbox-traffic",
      decoy.connections === 0 && decoy.requests === 0,
      controlDecoy.connections > 0,
      `sandbox connections ${decoy.connections}, requests ${decoy.requests} | control connections ${controlDecoy.connections}`,
    );
  } finally {
    await sandboxed.close();
    decoyServer.close();
    process.off("uncaughtException", onError);
    process.off("unhandledRejection", onError);
  }
  rows.push(...(await runHostileRows(makeDriver, runtime)));
  check("host no-uncaught-errors", hostErrors.length === 0, hostErrors.join(" | "));
  return rows;
}
