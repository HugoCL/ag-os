import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { UserId } from "../../protocol/src/index.ts";
import { type ChangeSet, ChangeSetBuilder, meets } from "./change-sets.ts";
import { Kernel, RefusedError } from "./kernel.ts";
import { SQL_DATABASE_BYTES, SQL_RESULT_BYTES, SqlPool, sqlWriterLockPath } from "./sqlite.ts";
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
  const { result: capped } = await Promise.race(flood);
  assert.equal(capped.status === "error" && capped.code, "sql_busy");
  const other = await pool.run({ path: join(dir, "beta.sqlite"), mode: "query", args: ["SELECT 1 AS n"] });
  assert.deepEqual(other.result, { status: "done", value: [{ n: 1 }] });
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
  return { dir, path, store, org, workspace, app, process };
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

test("an orphan SQL worker cannot write after startup recovery", { timeout: 15_000 }, async (t) => {
  const { dir, path, store, org, app, process: guest } = fixture(t);
  assert.equal((await store.dispatch(org, guest.id, "DB", "exec", [create])).status, "done");
  await store.close();

  const appPath = join(dir, "app-state", `${org}-${app.id}.sqlite`);
  const ready = join(dir, "ready");
  const resume = join(dir, "resume");
  const finished = join(dir, "finished");
  const preload = `
    import { existsSync, writeFileSync } from "node:fs";
    import { DatabaseSync } from "node:sqlite";
    import { isMainThread } from "node:worker_threads";
    if (isMainThread) {
      process.prependOnceListener("message", () => process.removeAllListeners("disconnect"));
      const send = process.send;
      process.send = function (message, ...args) {
        if (message.result) {
          writeFileSync(${JSON.stringify(finished)}, "");
          process.exit(0);
        }
        return send.call(this, message, ...args);
      };
    } else {
      const exec = DatabaseSync.prototype.exec;
      DatabaseSync.prototype.exec = function (sql) {
        const result = exec.call(this, sql);
        if (sql.includes("PRAGMA max_page_count")) {
          writeFileSync(${JSON.stringify(ready)}, "");
          const wait = new Int32Array(new SharedArrayBuffer(4));
          const deadline = Date.now() + 12_000;
          while (!existsSync(${JSON.stringify(resume)})) {
            if (Date.now() >= deadline) throw new Error("Timed out waiting for the test to resume SQL.");
            Atomics.wait(wait, 0, 0, 10);
          }
        }
        return result;
      };
    }
  `;
  const source = `
    import { spawn } from "node:child_process";
    import { SqlPool, sqlWriterLockPath } from ${JSON.stringify(new URL("./sqlite.ts", import.meta.url).href)};
    import { Store } from ${JSON.stringify(new URL("./store.ts", import.meta.url).href)};
    const [path, org, guest, appPath, preload, statement] = process.argv.slice(1);
    SqlPool.prototype.run = function () {
      const worker = spawn(process.execPath, ["--import", preload,
        ${JSON.stringify(new URL("./sqlite-worker.js", import.meta.url).pathname)},
        "${SQL_DATABASE_BYTES}", "${SQL_RESULT_BYTES}"],
        { stdio: ["ignore", "ignore", "inherit", "ipc"] });
      worker.send({ path: appPath, lockPath: sqlWriterLockPath(appPath), mode: "exec", args: [statement], changeSetLimit: 1000 });
      return new Promise(() => {});
    };
    await new Store(path).dispatch(org, guest, "DB", "exec", [statement]);
  `;
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      source,
      path,
      org,
      guest.id,
      appPath,
      `data:text/javascript,${encodeURIComponent(preload)}`,
      insert,
    ],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  const exit = once(child, "exit");
  t.after(() => child.kill("SIGKILL"));
  while (!existsSync(ready)) {
    assert.equal(child.exitCode, null);
    await delay(10, undefined, { signal: t.signal });
  }
  child.kill("SIGKILL");
  await exit;
  const restarted = new Store(path);
  try {
    {
      using lock = new DatabaseSync(sqlWriterLockPath(appPath));
      lock.exec("BEGIN IMMEDIATE");
      await assert.rejects(restarted.recoverActions(), /database is locked/);
      const last = restarted.listAudit(org).at(-1);
      assert.equal(last?.kind, "capability.effect.start");
    }
    await restarted.recoverActions();
    writeFileSync(resume, "");
    while (!existsSync(finished)) await delay(10, undefined, { signal: t.signal });
    using db = new DatabaseSync(appPath);
    assert.deepEqual(
      db
        .prepare(select)
        .all()
        .map(({ text }) => text),
      [],
    );
    assert.equal((await restarted.dispatch(org, guest.id, "DB", "exec", [insert])).status, "done");
    assert.deepEqual(
      db
        .prepare(select)
        .all()
        .map(({ text }) => text),
      ["durable"],
    );
  } finally {
    await restarted.close();
  }
});

for (const failure of ["once", "precise", "all"] as const) {
  test(`SQL audit outcome failure (${failure}) preserves the App's change sequence`, async (t) => {
    const { path, store, org, app } = fixture(t);
    const kernel = new Kernel(store, {
      container: () => ({
        runtime: "container",
        async spawn() {
          return {
            exited: new Promise<never>(() => {}),
            invoke: async () => "rendered",
            stop: async () => {},
          };
        },
        shutdown: async () => {},
      }),
    });
    t.after(() => store.close());
    const renderProcess = await kernel.startApp(org, app.id);
    const render = () => kernel.invoke(org, renderProcess.id, "render", [], { readOnly: true });
    const call = (mode: string, sql: string) => store.dispatch(org, renderProcess.id, "DB", mode, [sql]);
    assert.equal((await call("exec", create)).status, "done");
    using db = new DatabaseSync(path);
    const sequence = () => db.prepare("SELECT change_sequence AS n FROM app WHERE id = ?").get(app.id)?.n;
    const before = Number(sequence());

    const prepare = DatabaseSync.prototype.prepare;
    let remaining = failure === "once" ? 1 : Infinity;
    t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
      const statement = prepare.call(this, sql);
      if (sql.includes("INSERT INTO audit_event")) {
        const run = statement.run;
        statement.run = (...args: unknown[]): ReturnType<typeof run> => {
          const detail = typeof args[6] === "string" ? JSON.parse(args[6]) : null;
          if (
            remaining > 0 &&
            args[3] === "capability.call" &&
            detail?.callId &&
            (failure === "all" || detail.status !== "unknown")
          ) {
            remaining--;
            throw new Error("control database write failed");
          }
          return Reflect.apply(run, statement, args);
        };
      }
      return statement;
    });

    const result = await call("exec", insert);
    if (failure === "once") {
      assert.equal(result.status, "done", "retry records the original outcome");
    } else {
      assert.equal(result.status === "error" && result.code, "internal");
    }
    if (failure === "all") {
      assert.equal(sequence(), before);
      const blocked = await call("query", select);
      assert.equal(
        blocked.status === "error" && blocked.code,
        "internal",
        "the App refuses calls while reconciliation fails",
      );
      await assert.rejects(render(), (error) => error instanceof RefusedError && error.code === "internal");
      remaining = 0;
    }
    assert.deepEqual(await call("query", select), { status: "done", value: [{ text: "durable" }] });
    assert.equal(await render(), "rendered");
    assert.equal(sequence(), before + 1);
    const outcome = db
      .prepare(`SELECT detail FROM audit_event WHERE kind = 'capability.call'
      AND detail ->> '$.method' = 'exec' ORDER BY sequence DESC LIMIT 1`)
      .get();
    const detail = JSON.parse(String(outcome?.detail));
    assert.equal(detail.status, failure === "once" ? "done" : "unknown");
    if (failure !== "once") assert.deepEqual(writeSet(detail)?.entries, [{ kind: "app" }]);
    await kernel.shutdown();
  });
}

test("killing the kernel after SQL commits recovers the durable start once", { timeout: 15_000 }, async (t) => {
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
      assert.deepEqual(result.result, { status: "done", value: null });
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
    const sequence = () => {
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        return (db.prepare("SELECT change_sequence FROM app WHERE id = ?").get(app.id) as { change_sequence: number })
          .change_sequence;
      } finally {
        db.close();
      }
    };
    const before = sequence();
    restarted.pruneAudit(org, Date.now() + 10 * 365 * 24 * 60 * 60 * 1000);
    await restarted.recoverActions();
    await restarted.recoverActions();
    assert.equal(sequence(), before + 1, "recovery moves the App's change sequence once");
    const recovered = restarted
      .listAudit(org)
      .filter(
        ({ kind, detail }) => kind === "capability.call" && (detail as { callId?: string } | null)?.callId === callId,
      );
    assert.equal(recovered.length, 1);
    assert.equal((recovered[0]?.detail as { status?: string } | undefined)?.status, "unknown");
    assert.deepEqual(writeSet(recovered[0]?.detail)?.entries, [{ kind: "app" }]);
    assert.deepEqual((recovered[0]?.detail as { actor: unknown } | undefined)?.actor, LOCAL_OWNER);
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
  assert.ok(
    store
      .listAudit(org)
      .filter(({ kind }) => kind === "capability.call")
      .every(({ detail }) => writeSet(detail) === undefined),
  );
  assert.deepEqual(await store.dispatch(org, process.id, "DB", "query", ["SELECT name FROM sqlite_schema"], luz), {
    status: "done",
    value: [],
  });
  // Control: the same statement from the owner, outside a view.
  assert.deepEqual(await store.dispatch(org, process.id, "DB", "exec", [create]), { status: "done", value: null });
  assert.ok(events().includes("capability.effect.start"));
  assert.deepEqual(writeSet(store.listAudit(org).at(-1)?.detail)?.entries, [{ kind: "app" }]);
});

function writeSet(detail: unknown): ChangeSet | undefined {
  return (detail as { writeSet?: ChangeSet } | undefined)?.writeSet;
}

test("SQLite changes match view reads, schema aliases, sequence and stats", async (t) => {
  const { store, org, app, workspace, process } = fixture(t);
  t.after(() => store.close());
  const other = store.createResource(org, workspace.id, "sqlite");
  store.createGrant(org, app.id, other.id, "OTHER", ["query"]);
  const last = () => store.listAudit(org).findLast(({ kind }) => kind === "capability.call")?.detail;
  const exec = async (sql: string) => {
    assert.equal((await store.dispatch(org, process.id, "DB", "exec", [sql])).status, "done");
    const writes = writeSet(last());
    assert.ok(writes, "an accepted SQL exec records a write set");
    return writes;
  };
  const query = async (sql: string, binding = "DB") => {
    const reads = new ChangeSetBuilder(org, app.id);
    assert.equal(
      (await store.dispatch(org, process.id, binding, "query", [sql], LOCAL_OWNER, { reads })).status,
      "done",
    );
    assert.equal(writeSet(last()), undefined);
    return reads.seal();
  };

  assert.deepEqual((await exec("CREATE TABLE PrivateTable (id INTEGER PRIMARY KEY AUTOINCREMENT, n)")).entries, [
    { kind: "app" },
  ]);
  await exec("CREATE VIEW V AS SELECT * FROM PrivateTable");
  const table = await query("SELECT * FROM PRIVATETABLE");
  assert.deepEqual(table, await query("SELECT * FROM privatetable", "OTHER"));
  const view = await query("SELECT * FROM V");
  const schema = await query("SELECT * FROM sqlite_schema");
  assert.deepEqual(schema, await query("PRAGMA table_info(PrivateTable)"));
  assert.ok(meets(schema, await query("SELECT * FROM pragma_table_info('PrivateTable')")));
  const insert = await exec("INSERT INTO PrivateTable (n) VALUES (1)");
  assert.ok(!JSON.stringify(last()).toLowerCase().includes("privatetable"));
  assert.ok(meets(insert, table));
  assert.ok(meets(insert, view));
  assert.ok(meets(insert, await query("SELECT * FROM sqlite_sequence")));
  // SQLite accepts an empty quoted table name, and it is still a table.
  await exec('CREATE TABLE "" (valor TEXT)');
  const empty = await query('SELECT valor FROM ""');
  assert.notDeepEqual(empty.entries, [], "a read of the table named '' records it");
  const emptyWrite = await exec(`INSERT INTO "" VALUES ('nuevo')`);
  assert.notDeepEqual(emptyWrite.entries, [], "a write to the table named '' records it");
  assert.ok(meets(emptyWrite, empty));
  // `dbstat` reads the pages of every table, so a read of it depends on the whole App.
  assert.ok(meets(insert, await query("SELECT ncell FROM dbstat WHERE name = 'PrivateTable'")));

  await exec("ANALYZE");
  const analyzeAgain = await exec("ANALYZE");
  assert.ok(meets(analyzeAgain, await query("SELECT * FROM sqlite_stat1")));
  const rename = await exec("ALTER TABLE PrivateTable RENAME TO NewName");
  assert.deepEqual(rename.entries, [{ kind: "app" }]);
  assert.ok(meets(rename, await query("SELECT * FROM NewName")));
});

test("SQLite records cascades, REPLACE and an UPDATE OR FAIL that commits before failing", async (t) => {
  const { store, org, app, process } = fixture(t);
  t.after(() => store.close());
  const exec = async (sql: string, status = "done") => {
    const result = await store.dispatch(org, process.id, "DB", "exec", [sql]);
    assert.equal(result.status, status);
    const detail = store.listAudit(org).findLast(({ kind }) => kind === "capability.call")?.detail;
    const writes = writeSet(detail);
    assert.ok(writes);
    return writes;
  };
  const query = async (sql: string) => {
    const reads = new ChangeSetBuilder(org, app.id);
    const result = await store.dispatch(org, process.id, "DB", "query", [sql], LOCAL_OWNER, { reads });
    return { result, reads: reads.seal() };
  };

  await exec("CREATE TABLE parent (id INTEGER PRIMARY KEY)");
  await exec(
    "CREATE TABLE child (id INTEGER PRIMARY KEY, parent REFERENCES parent ON UPDATE CASCADE ON DELETE CASCADE)",
  );
  await exec("CREATE TABLE grandchild (id INTEGER PRIMARY KEY, child REFERENCES child ON DELETE CASCADE)");
  const seed = async () => {
    await exec("INSERT INTO parent VALUES (1)");
    await exec("INSERT INTO child VALUES (1, 1)");
    await exec("INSERT INTO grandchild VALUES (1, 1)");
  };
  const parent = (await query("SELECT * FROM parent")).reads;
  const child = (await query("SELECT * FROM child")).reads;
  const grandchild = (await query("SELECT * FROM grandchild")).reads;
  await seed();
  const update = await exec("UPDATE parent SET id = 2");
  assert.ok(meets(update, parent));
  assert.ok(meets(update, child));
  assert.ok(!meets(update, grandchild));
  const deleted = await exec("DELETE FROM parent WHERE id = 2");
  assert.ok([parent, child, grandchild].every((reads) => meets(deleted, reads)));
  await seed();
  const replaced = await exec("REPLACE INTO parent VALUES (1)");
  assert.ok([parent, child, grandchild].every((reads) => meets(replaced, reads)));
  await exec("INSERT INTO child VALUES (1, 1)");
  await exec("INSERT INTO grandchild VALUES (1, 1)");
  assert.deepEqual((await exec("DROP TABLE parent")).entries, [{ kind: "app" }]);
  assert.deepEqual((await query("SELECT * FROM grandchild")).result, { status: "done", value: [] });

  await exec("CREATE TABLE unique_rows (id INTEGER PRIMARY KEY, n UNIQUE)");
  await exec("INSERT INTO unique_rows VALUES (1, 1), (2, 2)");
  const partial = await exec("UPDATE OR FAIL unique_rows SET n = 3", "error");
  const after = await query("SELECT n FROM unique_rows ORDER BY id");
  assert.deepEqual(after.result, { status: "done", value: [{ n: 3 }, { n: 2 }] });
  assert.ok(meets(partial, after.reads));
});

test("a timed out SQL worker records an unknown whole-App write", { timeout: 12_000 }, async (t) => {
  const { store, org, process } = fixture(t);
  t.after(() => store.close());
  assert.equal((await store.dispatch(org, process.id, "DB", "exec", [create])).status, "done");
  const timedOut = await store.dispatch(org, process.id, "DB", "exec", [
    "WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<1000000000) INSERT INTO notes SELECT sum(n) FROM seq",
  ]);
  assert.equal(timedOut.status === "error" && timedOut.code, "sql_timeout");
  const detail = store.listAudit(org).findLast(({ kind }) => kind === "capability.call")?.detail;
  assert.equal((detail as { status: string }).status, "unknown");
  assert.deepEqual(writeSet(detail)?.entries, [{ kind: "app" }]);
});

test("SQLite write sets with over 1000 tables collapse to the App", async (t) => {
  const { store, dir, org, app, process } = fixture(t);
  t.after(() => store.close());
  assert.equal(
    (await store.dispatch(org, process.id, "DB", "exec", ["CREATE TABLE root (id INTEGER PRIMARY KEY)"])).status,
    "done",
  );
  {
    using db = new DatabaseSync(join(dir, "app-state", `${org}-${app.id}.sqlite`));
    db.exec("BEGIN");
    for (let i = 0; i < 1_000; i++) {
      db.exec(`CREATE TABLE child_${i} (parent REFERENCES root ON DELETE CASCADE)`);
    }
    db.exec("INSERT INTO root VALUES (1); COMMIT");
  }
  assert.deepEqual(await store.dispatch(org, process.id, "DB", "exec", ["DELETE FROM root WHERE id = 1"]), {
    status: "done",
    value: null,
  });
  const event = store.listAudit(org).findLast(({ kind }) => kind === "capability.call");
  assert.deepEqual(writeSet(event?.detail)?.entries, [{ kind: "app" }]);
});
