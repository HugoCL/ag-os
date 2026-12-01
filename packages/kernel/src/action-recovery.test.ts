import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { promisify } from "node:util";
import { frameFrom, type JsonValue, MAX_JSON_DEPTH } from "@ag-os/protocol";
import { startLocalOwner } from "./server.ts";
import { SqlPool } from "./sqlite.ts";
import { Store } from "./store.ts";

const exec = promisify(execFile);
const increment = "UPDATE counter SET n = n + 1";

async function fixture(t: TestContext, type: "kv" | "sqlite") {
  const dir = mkdtempSync(join(homedir(), ".agos-action-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "control.sqlite");
  const store = new Store(path);
  const org = store.createOrg();
  const workspace = store.createWorkspace(org, "Taller");
  const bundle = store.uploadBundle(org, "main.js", [{ path: "main.js", bytes: Uint8Array.of(1) }]);
  const app = store.createApp(org, "Contador", workspace.id, bundle.id, "container");
  const resource = store.createResource(org, workspace.id, type);
  const guest = store.startProcess(org, app.id).process;
  const write = type === "kv" ? "put" : "exec";
  let countPath = path;
  if (type === "kv") {
    using db = new DatabaseSync(path);
    db.exec(`
      CREATE TABLE counter (n INTEGER) STRICT;
      INSERT INTO counter VALUES (0);
      CREATE TRIGGER count_insert AFTER INSERT ON kv_entry BEGIN UPDATE counter SET n = n + 1; END;
      CREATE TRIGGER count_update AFTER UPDATE ON kv_entry BEGIN UPDATE counter SET n = n + 1; END;
    `);
  } else {
    store.createGrant(org, app.id, resource.id, "SETUP", ["exec"]);
    for (const sql of ["CREATE TABLE counter (n INTEGER) STRICT", "INSERT INTO counter VALUES (0)"]) {
      assert.equal((await store.dispatch(org, guest.id, "SETUP", "exec", [sql])).status, "done");
    }
    countPath = join(dir, "app-state", `${org}-${app.id}.sqlite`);
  }
  const count = () => {
    using db = new DatabaseSync(countPath, { readOnly: true });
    return db.prepare("SELECT n FROM counter").get()?.n;
  };
  const grant = store.createGrant(org, app.id, resource.id, "WRITE", [write], "manual");
  const pending = await store.dispatch(org, guest.id, "WRITE", write, type === "kv" ? ["key", 1] : [increment]);
  assert.equal(pending.status, "pending");
  return { dir, path, store, org, id: pending.actionId, count, grant, guest };
}

type CrashPoint = "approved" | "applying" | "effect";

function crashDuringApproval(path: string, org: string, id: string, type: string, point: CrashPoint) {
  const source = `
    import assert from "node:assert/strict";
    import { DatabaseSync } from "node:sqlite";
    import { SqlPool } from ${JSON.stringify(new URL("./sqlite.ts", import.meta.url).href)};
    import { Store } from ${JSON.stringify(new URL("./store.ts", import.meta.url).href)};
    const [path, org, id, type, point] = process.argv.slice(1);
    const store = new Store(path);
    const exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function (sql) {
      const result = exec.call(this, sql);
      if (sql !== "COMMIT") return result;
      const state = this.prepare("SELECT state FROM action WHERE id = ?").get(id).state;
      const kvEffect = type === "kv" && point === "effect" &&
        state === "applied" && this.prepare("SELECT n FROM counter").get().n === 1;
      if (state === point || kvEffect) {
        if (point === "applying") assert.equal(this.prepare("PRAGMA synchronous").get().synchronous, 2);
        process.kill(process.pid, "SIGKILL");
      }
      return result;
    };
    const run = SqlPool.prototype.run;
    SqlPool.prototype.run = async function (request) {
      const result = await run.call(this, request);
      if (point === "effect") {
        assert.equal(result.result.status, "done");
        process.kill(process.pid, "SIGKILL");
      }
      return result;
    };
    await store.decideAction(org, id, "approve");
    throw new Error("Missed crash point");
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", source, path, org, id, type, point], {
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(result.signal, "SIGKILL", result.stderr || result.error?.message);
}

async function restart(t: TestContext, dir: string) {
  const kernel = await startLocalOwner({ dir, port: 0, devLocalOwner: true });
  t.after(() => kernel.close());
  const env: NodeJS.ProcessEnv = { ...process.env, AGOS_STATE_DIR: dir, AGOS_PORT: String(kernel.address.port) };
  delete env.AGOS_URL;
  delete env.AGOS_API_TOKEN;
  return async (...args: string[]) => {
    const { stdout, stderr } = await exec(
      process.execPath,
      [new URL("../../cli/src/agos.ts", import.meta.url).pathname, "action", ...args],
      { env },
    );
    return { value: JSON.parse(stdout), stderr };
  };
}

for (const type of ["kv", "sqlite"] as const) {
  for (const point of ["approved", "applying", "effect"] as const) {
    test(`${type}: recovery after killing the kernel at ${point}`, { timeout: 20_000 }, async (t) => {
      const { dir, path, store, org, id, count, guest } = await fixture(t, type);
      assert.equal(count(), 0);
      await store.close();
      crashDuringApproval(path, org, id, type, point);
      assert.equal(count(), point === "effect" ? 1 : 0);
      const cli = await restart(t, dir);
      const {
        value: [action],
      } = await cli("list");
      assert.equal(action.id, id);
      const kvCommitted = type === "kv" && point === "effect";
      assert.equal(action.state, point === "approved" || kvCommitted ? "applied" : "unknown");
      assert.equal(count(), point === "applying" ? 0 : 1);
      using db = new DatabaseSync(path, { readOnly: true });
      const restarted = db
        .prepare(`SELECT sequence FROM audit_event
        WHERE org_id = ? AND subject_id = ? AND kind = 'process.stop'
        AND json_extract(detail, '$.reason') = 'kernel_restarted'`)
        .get(org, guest.id);
      const recovered = db
        .prepare(`SELECT MAX(sequence) AS sequence FROM audit_event
        WHERE org_id = ? AND subject_id = ? AND kind = 'action.transition'`)
        .get(org, id);
      assert.ok(restarted && recovered);
      assert.ok(
        kvCommitted
          ? Number(recovered.sequence) < Number(restarted.sequence)
          : Number(restarted.sequence) < Number(recovered.sequence),
      );
      if (point === "applying") {
        const { value } = await cli("drop", id);
        assert.equal(value.state, "denied");
        assert.equal(count(), 0);
      }
      if (kvCommitted) {
        assert.equal((await cli("approve", id)).value.state, "applied");
        assert.equal(count(), 1);
      } else if (point === "effect") {
        await assert.rejects(cli("approve", id), /Transición/);
        const { value, stderr } = await cli("retry", id);
        assert.equal(value.state, "applied");
        assert.match(stderr, /La primera ejecución puede haber surtido efecto/);
        assert.equal(count(), 2);
        const transition = db
          .prepare(`SELECT actor_id, detail FROM audit_event
          WHERE org_id = ? AND subject_id = ? AND kind = 'action.transition'
          AND json_extract(detail, '$.reason') = 'retry'`)
          .get(org, id);
        assert.equal(transition?.actor_id, "local-owner");
        assert.deepEqual(JSON.parse(transition?.detail as string), {
          from: "unknown",
          to: "approved",
          reason: "retry",
        });
      }
    });
  }

  test(`${type}: recovery denies an approved action if its grant was revoked before the effect`, async (t) => {
    const { dir, path, store, org, id, grant, count } = await fixture(t, type);
    await store.close();
    crashDuringApproval(path, org, id, type, "approved");
    const beforeRestart = new Store(path);
    try {
      assert.equal(beforeRestart.listActions(org)[0]?.state, "approved");
      beforeRestart.revokeGrant(org, grant.id);
    } finally {
      await beforeRestart.close();
    }
    const cli = await restart(t, dir);
    assert.equal((await cli("list")).value[0]?.state, "denied");
    assert.equal(count(), 0);
  });
}

test("concurrent SQLite approvals start one effect", async (t) => {
  const { store, org, id, count } = await fixture(t, "sqlite");
  t.after(() => store.close());
  const verdicts = await Promise.all([store.decideAction(org, id, "approve"), store.decideAction(org, id, "approve")]);
  // The first approval waits for the gate of the App before it applies, so the second one sees `approved`.
  assert.deepEqual(
    verdicts.map(({ state }) => state),
    ["applied", "approved"],
  );
  assert.equal(count(), 1);
  assert.equal((await store.decideAction(org, id, "approve")).state, "applied");
  assert.equal(count(), 1);
});

for (const pathToApply of ["approve", "recovery", "retry"] as const) {
  test(`a disabled resource type blocks a manual write on ${pathToApply}`, async (t) => {
    const { path, store, org, id, count } = await fixture(t, "kv");
    if (pathToApply !== "approve") {
      await store.close();
      crashDuringApproval(path, org, id, "kv", pathToApply === "recovery" ? "approved" : "applying");
    }
    const active = pathToApply === "approve" ? store : new Store(path);
    t.after(() => active.close());
    active.setResourceType(org, "kv", false);
    if (pathToApply !== "approve") await active.recoverActions();
    if (pathToApply !== "recovery") await active.decideAction(org, id, pathToApply);

    assert.equal(active.listActions(org)[0]?.state, "denied");
    assert.equal(count(), 0);
    assert.deepEqual(active.listObservations(org), []);
    const audit = active.listAudit(org);
    assert.deepEqual(audit.at(-1)?.detail, { from: "approved", to: "denied", reason: "resource_disabled" });
    assert.deepEqual(active.verifyAudit(org), { verified: audit.length });
  });
}

test("KV approval rolls back the effect when its outcome cannot commit", async (t) => {
  const { path, store, org, id, count } = await fixture(t, "kv");
  t.after(() => store.close());
  using db = new DatabaseSync(path);
  db.exec(`CREATE TRIGGER reject_outcome BEFORE INSERT ON audit_event
    WHEN NEW.kind = 'action.transition' AND json_extract(NEW.detail, '$.to') = 'applied'
    BEGIN SELECT RAISE(ABORT, 'outcome unavailable'); END`);
  await assert.rejects(store.decideAction(org, id, "approve"), /outcome unavailable/);
  assert.equal(count(), 0);
  assert.equal(store.listActions(org)[0]?.state, "applying");
  const outcome = db
    .prepare(`SELECT 1 FROM audit_event WHERE kind = 'capability.call'
      AND json_extract(detail, '$.actionId') = ? AND json_extract(detail, '$.status') = 'done'`)
    .get(id);
  assert.equal(outcome, undefined);
});

test("proposed KV arguments fit in the CLI action list", async (t) => {
  const { dir, store, org, guest } = await fixture(t, "kv");
  let boundary: JsonValue = 0;
  for (let i = 0; i < MAX_JSON_DEPTH - 3; i++) boundary = [boundary];
  const put = (value: JsonValue) => {
    const frame = frameFrom({
      type: "call",
      id: 1,
      invocation: "inv",
      binding: "WRITE",
      method: "put",
      args: ["key", value],
    });
    assert.equal(frame.type, "call");
    return store.dispatch(org, guest.id, frame.binding, frame.method, frame.args);
  };
  const tooDeep = await put([boundary]);
  const accepted = await put(boundary);
  assert.equal(accepted.status, "pending");
  await store.close();
  const cli = await restart(t, dir);
  const { value } = await cli("list");
  assert.equal(tooDeep.status, "error");
  assert.equal(tooDeep.code, "invalid_arguments");
  assert.equal(value.length, 2);
  assert.equal(value[1].id, accepted.actionId);
  assert.deepEqual(value[1].args, ["key", boundary]);
});

for (const code of ["sql_timeout", "sql_worker"]) {
  test(`SQLite approval can be dropped after ${code} following a commit`, async (t) => {
    const { path, store, org, id, count } = await fixture(t, "sqlite");
    t.after(() => store.close());
    const run = SqlPool.prototype.run;
    t.mock.method(SqlPool.prototype, "run", async function (this: SqlPool, request: Parameters<typeof run>[0]) {
      assert.equal((await run.call(this, request)).result.status, "done");
      return { result: { status: "error", code, message: code }, tables: null, lost: true };
    });
    assert.equal((await store.decideAction(org, id, "approve")).state, "unknown");
    assert.equal(count(), 1);
    using db = new DatabaseSync(path, { readOnly: true });
    const outcome = db
      .prepare(`SELECT json_extract(detail, '$.status') AS status FROM audit_event
        WHERE kind = 'capability.call' AND json_extract(detail, '$.actionId') = ? ORDER BY sequence DESC LIMIT 1`)
      .get(id);
    assert.equal(outcome?.status, "unknown");
    assert.equal((await store.decideAction(org, id, "drop")).state, "denied");
    assert.equal(count(), 1);
  });
}
