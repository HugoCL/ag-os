import { execFileSync } from "node:child_process";
import { closeSync, existsSync, openSync, truncateSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { SQL_DATABASE_BYTES } from "../../kernel/src/sqlite.ts";
import type { Runtime } from "../../protocol/src/index.ts";
import { type MakeDriver, sqliteSession } from "./fixture.ts";
import { healthDuringSql, SLOW_SQL } from "./sqlite-health.ts";
import type { Row } from "./suite.ts";

const MEMORY_SQL = `WITH RECURSIVE seq(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM seq WHERE x<280),
    blobs AS MATERIALIZED (SELECT randomblob(1048576) AS b FROM seq)
    SELECT sum(length(b)) AS bytes FROM blobs`;
const RESULT_SQL = "SELECT hex(zeroblob(600000)) AS large";
const QUOTA_SQL = `WITH RECURSIVE seq(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM seq WHERE x<55)
    INSERT INTO quota SELECT zeroblob(1048576) FROM seq`;
const CREATE = "CREATE TABLE notes (value, payload, big)";
const SELECT = "SELECT value, payload, big FROM notes";
const SAMPLE = { value: "hola", payload: { blob: "AP8=" }, big: { integer: "9223372036854775807" } };
const done = (value: unknown) => ({ status: "done", value });
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export async function runSqliteSuite(makeDriver: MakeDriver, runtime: Runtime = "container"): Promise<Row[]> {
  const rows: Row[] = [];
  const check = (id: string, pass: boolean, detail = "") =>
    rows.push({ id: `sqlite ${id}`, verdict: pass ? "PASS" : "FAIL", detail });
  const guarded = (id: string, result: unknown, code: string, control: () => boolean) => {
    let open = false;
    let note = "";
    try {
      open = control();
    } catch (error) {
      note = `: ${String(error)}`;
    }
    const blocked = equal(result, { status: "error", code });
    rows.push({
      id: `sqlite ${id}`,
      verdict: !blocked ? "FAIL" : open ? "PASS" : "UNPROVEN",
      detail: `${JSON.stringify(result)} | plain connection ${open ? "worked" : "failed"}${note}`,
    });
  };
  const session = sqliteSession(makeDriver, { runtime });
  const [a, b] = [session.app("Alfa"), session.app("Beta")];
  const plain = new DatabaseSync(join(session.dir, "control-probe.sqlite"));
  try {
    const alpha = await session.kernel.startApp(session.org, a.id);
    const beta = await session.kernel.startApp(session.org, b.id);
    const sql = (method: string, stmt: string) => session.call(alpha.id, method, stmt);
    const aPath = join(session.dir, "app-state", `${session.org}-${a.id}.sqlite`);
    const bPath = join(session.dir, "app-state", `${session.org}-${b.id}.sqlite`);
    check("creates a table", equal(await sql("exec", CREATE), done(null)));
    check(
      "binds a blob and a wide integer",
      equal(
        await session.call(
          alpha.id,
          "exec",
          "INSERT INTO notes VALUES (?, ?, ?)",
          SAMPLE.value,
          SAMPLE.payload,
          SAMPLE.big,
        ),
        done(null),
      ),
    );
    const stored = await sql("query", SELECT);
    check("reads JSON values", equal(stored, done([SAMPLE])), JSON.stringify(stored));
    check(
      "same grant target, separate app files",
      equal(await session.call(beta.id, "exec", CREATE), done(null)) &&
        equal(await session.call(beta.id, "query", SELECT), done([])) &&
        existsSync(aPath) &&
        existsSync(bPath),
    );

    plain.exec(`${CREATE}; CREATE TABLE quota (payload); PRAGMA temp_store = MEMORY`);
    for (const [id, statement] of [
      ["insert", "INSERT INTO notes(value) VALUES ('control')"],
      ["create", "CREATE TABLE added (x)"],
      ["writing pragma", "PRAGMA user_version = 12"],
    ] as const) {
      guarded(`query denies ${id}`, await sql("query", statement), "sql_denied", () => {
        plain.exec(statement);
        return true;
      });
    }
    check("query did not change rows", equal(await sql("query", SELECT), stored));
    check(
      "allowed schema pragma",
      equal(await sql("query", "SELECT count(*) AS n FROM pragma_table_info('notes')"), done([{ n: 3 }])),
    );

    const exported = join(session.dir, "exported.sqlite");
    const extension = join(session.dir, "probe.so");
    execFileSync("cc", [
      "-shared",
      "-fPIC",
      "-o",
      extension,
      fileURLToPath(new URL("../sqlite-extension.c", import.meta.url)),
    ]);
    for (const [id, statement, control] of [
      [
        "attach other app",
        `ATTACH '${bPath}' AS other`,
        () => !!plain.prepare("SELECT count(*) AS n FROM other.notes").get(),
      ],
      ["vacuum into host path", `VACUUM INTO '${exported}'`, () => existsSync(exported)],
      ["trigger", "CREATE TRIGGER tr AFTER INSERT ON notes BEGIN SELECT 1; END", () => true],
      ["virtual table", "CREATE VIRTUAL TABLE vt USING fts5(content)", () => true],
      ["temporary table", "CREATE TEMP TABLE tmp (x)", () => true],
      ["unlisted pragma", "PRAGMA cache_size = 42", () => plain.prepare("PRAGMA cache_size").get()?.cache_size === 42],
    ] as const) {
      const result = await sql("exec", statement);
      if (id === "vacuum into host path") check("host path untouched", !existsSync(exported));
      guarded(`denies ${id}`, result, "sql_denied", () => {
        plain.exec(statement);
        return control();
      });
    }
    const load = `SELECT load_extension('${extension}')`;
    guarded("denies extension", await sql("exec", load), "sql_denied", () => {
      execFileSync("python3", [
        "-c",
        'import sqlite3, sys; db = sqlite3.connect(":memory:"); db.enable_load_extension(True); db.execute(sys.argv[1])',
        load,
      ]);
      return true;
    });
    guarded(
      "bounds results",
      await sql("query", RESULT_SQL),
      "sql_result_limit",
      () => String(plain.prepare(RESULT_SQL).get()?.large).length === 1_200_000,
    );
    guarded(
      "bounds native memory",
      await sql("query", MEMORY_SQL),
      "sql_memory",
      () => plain.prepare(MEMORY_SQL).get()?.bytes === 280 * 1_048_576,
    );
    check(
      "other app reads after memory failure",
      equal(await session.call(beta.id, "query", "SELECT 1 AS n"), done([{ n: 1 }])),
    );

    await sql("exec", "CREATE TABLE quota (payload)");
    guarded(
      "limits database growth",
      await sql("exec", QUOTA_SQL),
      "sql_quota",
      () => plain.prepare(QUOTA_SQL).run().changes === 55,
    );
    check("quota refusal rolls back", equal(await sql("query", "SELECT count(*) AS n FROM quota"), done([{ n: 0 }])));
    const wal = `${aPath}-wal`;
    closeSync(openSync(wal, "w"));
    truncateSync(wal, SQL_DATABASE_BYTES);
    const insert = "INSERT INTO notes(value) VALUES ('quota')";
    guarded(
      "counts WAL against quota",
      await sql("exec", insert),
      "sql_quota",
      () => plain.prepare(insert).run().changes === 1,
    );
    truncateSync(wal, 0);

    await session.kernel.stopProcess(session.org, alpha.id);
    const restarted = await session.kernel.startApp(session.org, a.id);
    check("state survives app restart", equal(await session.call(restarted.id, "query", SELECT), stored));
  } finally {
    plain.close();
    await session.close();
  }
  const health = await healthDuringSql(makeDriver, runtime);
  guarded("stops timed-out statement", health.result, "sql_timeout", () => {
    const db = new DatabaseSync(":memory:");
    try {
      return db.prepare(SLOW_SQL).get()?.n === 70_000_000;
    } finally {
      db.close();
    }
  });
  check(
    "health stays responsive during SQL",
    health.p95 < 50,
    `p95 ${health.p95.toFixed(3)} ms, ${health.samples.length} calls`,
  );
  check("new statement works after timeout", health.recovered);
  return rows;
}
