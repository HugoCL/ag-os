import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, constants as sqlite } from "node:sqlite";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

const READ = new Set([sqlite.SQLITE_SELECT, sqlite.SQLITE_READ, sqlite.SQLITE_RECURSIVE]);
const DATA_WRITE = new Set([sqlite.SQLITE_INSERT, sqlite.SQLITE_UPDATE, sqlite.SQLITE_DELETE]);
const SCHEMA_WRITE = new Set([
  sqlite.SQLITE_CREATE_TABLE,
  sqlite.SQLITE_DROP_TABLE,
  sqlite.SQLITE_ALTER_TABLE,
  sqlite.SQLITE_CREATE_INDEX,
  sqlite.SQLITE_DROP_INDEX,
  sqlite.SQLITE_CREATE_VIEW,
  sqlite.SQLITE_DROP_VIEW,
]);
const WRITE = new Set([
  ...DATA_WRITE,
  ...SCHEMA_WRITE,
  sqlite.SQLITE_REINDEX,
  sqlite.SQLITE_ANALYZE,
  sqlite.SQLITE_TRANSACTION,
  sqlite.SQLITE_SAVEPOINT,
]);
const PRAGMAS = new Set([
  "table_info",
  "table_xinfo",
  "table_list",
  "index_list",
  "index_info",
  "index_xinfo",
  "foreign_key_list",
]);
const PAGE_SIZE = 4096;
const WAL_OVERHEAD = 1024 * 1024;
const QUOTED_COMMENT_OR_POSITIONAL =
  /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^']|'')*'|"(?:[^"]|"")*"|\x60(?:[^\x60]|\x60\x60)*\x60|\[[^\]]*\]|\?/g;

function bindsExactly(statement, count) {
  const positional = statement.sourceSQL.replace(QUOTED_COMMENT_OR_POSITIONAL, (token) => {
    if (token !== "?") return token;
    count -= 1;
    return "NULL";
  });
  return count === 0 && positional === statement.expandedSQL;
}

function bind(value) {
  if (value === null || typeof value === "string" || typeof value === "number") return value;
  if (typeof value === "boolean") return value ? 1n : 0n;
  if (!Array.isArray(value) && Object.keys(value).length === 1) {
    if (typeof value.blob === "string") {
      const bytes = Buffer.from(value.blob, "base64");
      if (bytes.toString("base64") === value.blob) return bytes;
    }
    if (typeof value.integer === "string" && /^-?\d{1,19}$/.test(value.integer)) {
      const int = BigInt(value.integer);
      if (BigInt.asIntN(64, int) === int) return int;
    }
  }
  throw new TypeError();
}

function encode(value) {
  if (typeof value === "bigint") {
    return Number.isSafeInteger(Number(value)) ? Number(value) : { integer: value.toString() };
  }
  if (typeof value === "number" && !Number.isFinite(value)) return null;
  return value instanceof Uint8Array ? { blob: Buffer.from(value).toString("base64") } : value;
}

const WHOLE_DATABASE_READS = new Set(["dbstat", "sqlite_dbpage"]);

function confirmOwner() {
  return new Promise((resolve) => {
    parentPort.once("message", ({ ownerConfirmed }) => resolve(ownerConfirmed === true));
    parentPort.postMessage({ confirmOwner: true });
  });
}

async function run({ path, lockPath, mode, args, changeSetLimit }) {
  const { databaseBytes, resultBytes } = workerData;
  const maxPages = Math.floor((databaseBytes - WAL_OVERHEAD) / (2 * PAGE_SIZE + 24));
  const readOnly = mode === "query";
  const tables = new Set();
  let wholeApp = false;
  const addTable = (name) => {
    if (wholeApp) return;
    tables.add(name);
    if (tables.size > changeSetLimit) {
      wholeApp = true;
      tables.clear();
    }
  };
  const result = (outcome) => ({ ...outcome, tables: wholeApp ? null : [...tables] });
  let params;
  try {
    params = (args[1] ?? []).map(bind);
  } catch {
    return result({ error: "invalid_arguments" });
  }
  let db;
  let lock;
  let denied = false;
  try {
    if (!readOnly) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const bytes = [path, `${path}-wal`, `${path}-shm`, `${path}-journal`].reduce(
        (sum, file) => sum + (statSync(file, { throwIfNoEntry: false })?.size ?? 0),
        0,
      );
      if (bytes >= databaseBytes) return result({ error: "sql_quota" });
    }
    db = new DatabaseSync(readOnly && !existsSync(path) ? ":memory:" : path, {
      readOnly,
      readBigInts: true,
      limits: { attach: 0, length: 4 * 1024 * 1024 },
    });
    db.exec("PRAGMA trusted_schema = OFF; PRAGMA temp_store = MEMORY");
    if (!readOnly) {
      db.exec(`PRAGMA page_size = ${PAGE_SIZE}; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;
        PRAGMA wal_checkpoint(TRUNCATE); PRAGMA cache_spill = OFF; PRAGMA max_page_count = ${maxPages}`);
      // Keep the fence separate from guest SQL so it retains its usual autocommit and error semantics.
      lock = new DatabaseSync(lockPath);
      lock.exec("BEGIN IMMEDIATE");
      // A reply must come from the kernel after we take the lock, even if disconnect has yet to arrive.
      if (!(await confirmOwner())) return result({ error: "sql_cancelled" });
    } else {
      db.exec("PRAGMA query_only = ON");
    }
    db.setAuthorizer((action, first, second) => {
      if (READ.has(action)) {
        if (readOnly && action === sqlite.SQLITE_READ && typeof first === "string") {
          // `dbstat` and `sqlite_dbpage` read the pages of every table, so a read of them depends on the whole App.
          if (WHOLE_DATABASE_READS.has(first.toLowerCase())) wholeApp = true;
          else addTable(first);
        }
        return sqlite.SQLITE_OK;
      }
      if (!readOnly && WRITE.has(action)) {
        if (SCHEMA_WRITE.has(action)) wholeApp = true;
        if (DATA_WRITE.has(action) && typeof first === "string") {
          addTable(first);
          if (action === sqlite.SQLITE_INSERT && !first.toLowerCase().startsWith("sqlite_")) {
            addTable("sqlite_sequence");
          }
        }
        if (action === sqlite.SQLITE_ANALYZE) addTable("sqlite_stat1");
        return sqlite.SQLITE_OK;
      }
      if (action === sqlite.SQLITE_FUNCTION && second?.toLowerCase() !== "load_extension") return sqlite.SQLITE_OK;
      if (action === sqlite.SQLITE_PRAGMA && first && PRAGMAS.has(first.toLowerCase())) {
        if (readOnly) addTable("sqlite_schema");
        return sqlite.SQLITE_OK;
      }
      denied = true;
      return sqlite.SQLITE_DENY;
    });
    const sql = args[0];
    const statement = db.prepare(sql);
    if (sql.slice(statement.sourceSQL.length).trim() || !bindsExactly(statement, params.length)) {
      return result({ error: "invalid_arguments" });
    }
    if (!readOnly) {
      statement.run(...params);
      return result({ value: null });
    }
    const rows = [];
    let bytes = 2;
    for (const row of statement.iterate(...params)) {
      const encoded = Object.fromEntries(Object.entries(row).map(([column, value]) => [column, encode(value)]));
      bytes += Buffer.byteLength(JSON.stringify(encoded)) + (rows.length ? 1 : 0);
      if (bytes > resultBytes) return result({ error: "sql_result_limit" });
      rows.push(encoded);
    }
    return result({ value: rows });
  } catch (error) {
    const code = error instanceof Error && "errcode" in error ? Number(error.errcode) & 255 : 0;
    if (code === 7) return result({ error: "sql_memory" });
    if (code === 13) return result({ error: "sql_quota" });
    if (denied || code === 8 || code === 23) return result({ error: "sql_denied" });
    if (code === 18 && readOnly) return result({ error: "sql_result_limit" });
    return result({ error: "sql_error" });
  } finally {
    try {
      db?.close();
    } finally {
      lock?.close();
    }
  }
}

if (isMainThread) {
  const worker = new Worker(new URL(import.meta.url), {
    resourceLimits: { maxOldGenerationSizeMb: 48, maxYoungGenerationSizeMb: 8, stackSizeMb: 4 },
    workerData: { databaseBytes: Number(process.argv[2]), resultBytes: Number(process.argv[3]) },
  });
  process.on("disconnect", () => process.exit(0));
  process.on("message", (request) => worker.postMessage(request));
  worker.on("message", (message) => {
    if (message.confirmOwner) {
      process.send(message, (error) => {
        if (error) worker.postMessage({ ownerConfirmed: false });
      });
    } else {
      process.send?.(message);
    }
  });
  let failed = false;
  worker.on("error", (error) => {
    failed = true;
    const code = error.code === "ERR_WORKER_OUT_OF_MEMORY" ? "sql_memory" : "sql_worker";
    process.send?.({ result: { error: code }, exit: true }, () => process.exit(1));
  });
  worker.on("exit", (code) => {
    if (!failed) process.exit(code);
  });
} else {
  parentPort?.on("message", async (request) => {
    if ("mode" in request) parentPort.postMessage({ result: await run(request) });
  });
}
