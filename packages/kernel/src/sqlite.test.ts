import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import type { UserId } from "../../protocol/src/index.ts";
import { SqlPool } from "./sqlite.ts";
import { type InvocationActor, LOCAL_OWNER, Store } from "./store.ts";

const create = "CREATE TABLE notes (text TEXT NOT NULL)";
const insert = "INSERT INTO notes VALUES ('durable')";
const select = "SELECT text FROM notes";

test("one app cannot prevent another app using an idle SQL worker", { timeout: 10_000 }, async (t) => {
  const dir = mkdtempSync(join(homedir(), ".agos-sqlite-queue-test-"));
  const pool = new SqlPool();
  t.after(async () => {
    await pool.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const alpha = join(dir, "alpha.sqlite");
  const slow =
    "WITH RECURSIVE seq(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM seq WHERE n<100000000) SELECT max(n) FROM seq";
  const flood = Array.from({ length: 66 }, () => pool.run({ path: alpha, mode: "query", args: [slow] }));
  const capped = await Promise.race(flood);
  assert.equal(capped.status === "error" && capped.code, "sql_busy");
  const other = await pool.run({ path: join(dir, "beta.sqlite"), mode: "query", args: ["SELECT 1 AS n"] });
  assert.deepEqual(other, { status: "done", value: [{ n: 1 }] });
});

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(homedir(), ".agos-sqlite-test-"));
  const path = join(dir, "control.sqlite");
  const store = new Store(path);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const org = store.createOrg();
  const workspace = store.createWorkspace(org, "Datos");
  const bundle = store.uploadBundle(org, "app.js", [{ path: "app.js", bytes: Uint8Array.of(1) }]);
  const app = store.createApp(org, "Notas", workspace.id, bundle.id, "container");
  const resource = store.createResource(org, workspace.id, "sqlite");
  store.createGrant(org, app.id, resource.id, "DB", ["query", "exec"]);
  const { process } = store.startProcess(org, app.id);
  return { dir, path, store, org, app, process };
}

test("SQL bindings require exactly one value per positional placeholder", async (t) => {
  const { store, org, process } = fixture(t);
  t.after(() => store.close());
  const call = (mode: string, sql: string, params: (string | null)[] = []) =>
    store.dispatch(org, process.id, "DB", mode, [sql, params]);
  assert.deepEqual(await call("exec", "CREATE TABLE binds (value)"), { status: "done", value: null });
  for (const [mode, sql, params] of [
    ["exec", "INSERT INTO binds VALUES (?)", []],
    ["query", "SELECT ?", []],
    ["query", "SELECT ?", ["extra", "extra"]],
    ["query", "SELECT :named", []],
    ["query", "SELECT #named", []],
    ["query", "SELECT \uFEFF$named", []],
    ["query", "SELECT ?2", []],
  ] as const) {
    const result = await call(mode, sql, [...params]);
    assert.equal(result.status === "error" && result.code, "invalid_arguments");
  }
  assert.deepEqual(await call("query", "SELECT value FROM binds"), { status: "done", value: [] });
  assert.deepEqual(await call("exec", "INSERT INTO binds VALUES (?)", [null]), { status: "done", value: null });
  assert.deepEqual(await call("query", "SELECT '? :' AS [lit?], ? AS a$b /* ?20 */ -- ?\n", ["bound"]), {
    status: "done",
    value: [{ "lit?": "? :", a$b: "bound" }],
  });
});

test("an audit start failure prevents an app SQL effect", async (t) => {
  const { dir, path, store, org, process } = fixture(t);
  try {
    const db = new DatabaseSync(path);
    db.exec(`CREATE TRIGGER fail_start BEFORE INSERT ON audit_event
      WHEN NEW.kind = 'capability.effect.start'
      BEGIN SELECT RAISE(ABORT, 'audit failure'); END`);
    try {
      const failed = await store.dispatch(org, process.id, "DB", "exec", [create]);
      assert.equal(failed.status === "error" && failed.code, "internal");
      assert.equal(existsSync(join(dir, "app-state")), false);
      assert.equal(
        store.listAudit(org).some((x) => x.kind === "capability.effect.start"),
        false,
      );
      db.exec("DROP TRIGGER fail_start");
      assert.deepEqual(await store.dispatch(org, process.id, "DB", "exec", [create]), { status: "done", value: null });
    } finally {
      db.close();
    }
  } finally {
    await store.close();
  }
});

test("closing the store records why it discarded a queued SQL write", async (t) => {
  const { path, store, org, process } = fixture(t);
  const call = (statement: string) => store.dispatch(org, process.id, "DB", "exec", [statement]);
  assert.deepEqual(await call(create), { status: "done", value: null });
  const active = call(insert);
  const queued = call("INSERT INTO notes VALUES ('discarded')");
  await store.close();
  await active;
  const result = await queued;
  const reopened = new Store(path);
  try {
    const events = reopened.listAudit(org);
    const starts = events.filter((x) => x.kind === "capability.effect.start");
    const outcomes = events.filter((x) => x.kind === "capability.call");
    assert.equal(starts.length, 3);
    assert.equal(outcomes.length, 3);
    const queuedStart = starts.at(-1)?.detail;
    assert.ok(queuedStart && typeof queuedStart === "object" && !Array.isArray(queuedStart));
    const outcome = outcomes.find(
      ({ detail }) =>
        detail && typeof detail === "object" && !Array.isArray(detail) && detail.callId === queuedStart.callId,
    );
    assert.deepEqual(outcome?.detail, {
      binding: "DB",
      method: "exec",
      status: "error",
      callId: queuedStart.callId,
      code: "sql_cancelled",
      actor: LOCAL_OWNER,
    });
    assert.deepEqual(queuedStart.actor, LOCAL_OWNER, "the start of the effect names the actor too");
    assert.equal(starts.at(-1)?.actorId, "local-owner");
    assert.equal(result.status === "error" && result.code, "sql_cancelled");
    const rows = await reopened.dispatch(org, process.id, "DB", "query", [
      "SELECT text FROM notes WHERE text = 'discarded'",
    ]);
    assert.deepEqual(rows, { status: "done", value: [] });
  } finally {
    await reopened.close();
  }
});

test("killing the kernel after SQL commits leaves an unmatched durable start", { timeout: 15_000 }, async (t) => {
  const { path, store, org, app, process: guest } = fixture(t);
  assert.deepEqual(await store.dispatch(org, guest.id, "DB", "exec", [create]), { status: "done", value: null });
  await store.close();
  const source = `
    import assert from "node:assert/strict";
    import { DatabaseSync } from "node:sqlite";
    import { SqlPool } from ${JSON.stringify(new URL("./sqlite.ts", import.meta.url).href)};
    import { Store } from ${JSON.stringify(new URL("./store.ts", import.meta.url).href)};
    const [path, org, guest, statement] = process.argv.slice(1);
    const run = SqlPool.prototype.run;
    SqlPool.prototype.run = async function (request) {
      const reader = new DatabaseSync(path, { readOnly: true });
      const start = reader.prepare("SELECT kind, detail FROM audit_event ORDER BY sequence DESC LIMIT 1").get();
      assert.equal(start.kind, "capability.effect.start");
      assert.equal(start.detail.includes('"method":"exec"'), true);
      reader.close();
      const result = await run.call(this, request);
      assert.deepEqual(result, { status: "done", value: null });
      process.send(JSON.parse(start.detail).callId);
      return new Promise(() => {});
    };
    const store = new Store(path);
    await store.dispatch(org, guest, "DB", "exec", [statement]);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", source, path, org, guest.id, insert], {
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const exit = once(child, "exit");
  const [callId] = await Promise.race([
    once(child, "message"),
    exit.then(([code]) => {
      throw new Error(`El kernel terminó antes del efecto: ${code}.`);
    }),
  ]).finally(() => child.kill("SIGKILL"));
  assert.deepEqual(await exit, [null, "SIGKILL"]);
  const restarted = new Store(path);
  try {
    const unfinished = restarted
      .listAudit(org)
      .filter(
        ({ detail }) => detail && typeof detail === "object" && !Array.isArray(detail) && detail.callId === callId,
      );
    assert.deepEqual(
      unfinished.map(({ kind }) => kind),
      ["capability.effect.start"],
    );
    const { process: newGuest } = restarted.startProcess(org, app.id);
    assert.deepEqual(await restarted.dispatch(org, newGuest.id, "DB", "query", [select]), {
      status: "done",
      value: [{ text: "durable" }],
    });
  } finally {
    await restarted.close();
  }
});

test("an exec during a read-only invocation is refused before the SQL worker, and the owner's exec runs", async (t) => {
  const { store, org, process } = fixture(t);
  t.after(() => store.close());
  const luz: InvocationActor = { kind: "person", userId: "user-luz" as UserId, level: "reader" };
  const view = { readOnly: true };
  for (const [actor, context] of [
    [luz, {}],
    [LOCAL_OWNER, view],
  ] as const) {
    const refused = await store.dispatch(org, process.id, "DB", "exec", [create], actor, context);
    assert.equal(refused.status === "error" && refused.code, "read_only_caller");
  }
  const events = () => store.listAudit(org).map((event) => event.kind);
  assert.ok(!events().includes("capability.effect.start"), "a refused exec never starts an effect");
  assert.deepEqual(await store.dispatch(org, process.id, "DB", "query", ["SELECT name FROM sqlite_schema"], luz), {
    status: "done",
    value: [],
  });
  // Control: the same statement from the owner, outside a view.
  assert.deepEqual(await store.dispatch(org, process.id, "DB", "exec", [create]), { status: "done", value: null });
  assert.ok(events().includes("capability.effect.start"));
});
