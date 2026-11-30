// Throwaway prototype. Not product code. Do not import from here.
// Question: are table-level read and write sets derived from the SQLite authorizer callbacks
// complete under the kernel's allow list, and what do capturing and matching them cost?
import { DatabaseSync, constants as sqlite } from "node:sqlite";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Copied from packages/kernel/src/sqlite-worker.js (the allow list).
const READ = new Set([sqlite.SQLITE_SELECT, sqlite.SQLITE_READ, sqlite.SQLITE_RECURSIVE]);
const WRITE = new Set([
  sqlite.SQLITE_INSERT, sqlite.SQLITE_UPDATE, sqlite.SQLITE_DELETE,
  sqlite.SQLITE_CREATE_TABLE, sqlite.SQLITE_DROP_TABLE, sqlite.SQLITE_ALTER_TABLE,
  sqlite.SQLITE_CREATE_INDEX, sqlite.SQLITE_DROP_INDEX,
  sqlite.SQLITE_CREATE_VIEW, sqlite.SQLITE_DROP_VIEW,
  sqlite.SQLITE_REINDEX, sqlite.SQLITE_ANALYZE,
  sqlite.SQLITE_TRANSACTION, sqlite.SQLITE_SAVEPOINT,
]);
const PRAGMAS = new Set([
  "table_info", "table_xinfo", "table_list", "index_list", "index_info", "index_xinfo", "foreign_key_list",
]);

const dir = mkdtempSync(join(tmpdir(), "live-state-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

const ACTION_NAMES = new Map();
for (const [k, v] of Object.entries(sqlite)) {
  if (/^SQLITE_(CREATE_|DROP_|ALTER_TABLE|INSERT$|UPDATE$|DELETE$|SELECT$|READ$|PRAGMA$|TRANSACTION$|ATTACH$|DETACH$|REINDEX$|ANALYZE$|FUNCTION$|SAVEPOINT$|RECURSIVE$)/.test(k)) {
    ACTION_NAMES.set(v, k.slice(7));
  }
}
const DDL = new Set([
  sqlite.SQLITE_CREATE_TABLE, sqlite.SQLITE_DROP_TABLE, sqlite.SQLITE_ALTER_TABLE,
  sqlite.SQLITE_CREATE_INDEX, sqlite.SQLITE_DROP_INDEX, sqlite.SQLITE_CREATE_VIEW, sqlite.SQLITE_DROP_VIEW,
]);
const VOLATILE_FUNCTIONS = new Set([
  "random", "randomblob", "datetime", "date", "time", "julianday", "unixepoch", "strftime",
  "changes", "total_changes", "last_insert_rowid", "current_timestamp", "current_date", "current_time",
]);

// ---------- authorizers ----------

function plainAuthorizer(readOnly) {
  return (action, first, second) => {
    if (READ.has(action) || (!readOnly && WRITE.has(action))) return sqlite.SQLITE_OK;
    if (action === sqlite.SQLITE_FUNCTION && second?.toLowerCase() !== "load_extension") return sqlite.SQLITE_OK;
    if (action === sqlite.SQLITE_PRAGMA && first && PRAGMAS.has(first.toLowerCase())) return sqlite.SQLITE_OK;
    return sqlite.SQLITE_DENY;
  };
}

const SCHEMA_ALIASES = new Set(["sqlite_master", "sqlite_temp_master", "sqlite_schema", "sqlite_temp_schema"]);
const canon = (name) => {
  const lower = name.toLowerCase();
  return SCHEMA_ALIASES.has(lower) ? "sqlite_schema" : lower;
};

function newSink(withRaw) {
  return { raw: withRaw ? [] : null, read: new Set(), write: new Set(), ddl: false, pragma: false, fns: new Set(), calls: 0 };
}

function recordingAuthorizer(readOnly, sink) {
  return (action, first, second, dbName, source) => {
    sink.calls++;
    if (sink.raw) sink.raw.push([action, first, second, dbName, source]);
    let decision = sqlite.SQLITE_DENY;
    if (READ.has(action) || (!readOnly && WRITE.has(action))) decision = sqlite.SQLITE_OK;
    else if (action === sqlite.SQLITE_FUNCTION && second?.toLowerCase() !== "load_extension") decision = sqlite.SQLITE_OK;
    else if (action === sqlite.SQLITE_PRAGMA && first && PRAGMAS.has(first.toLowerCase())) decision = sqlite.SQLITE_OK;
    if (decision !== sqlite.SQLITE_OK) return decision;
    switch (action) {
      case sqlite.SQLITE_READ: sink.read.add(canon(first)); break;
      case sqlite.SQLITE_INSERT: case sqlite.SQLITE_UPDATE: case sqlite.SQLITE_DELETE:
      case sqlite.SQLITE_ANALYZE: case sqlite.SQLITE_REINDEX:
        if (first) sink.write.add(canon(first));
        break;
      case sqlite.SQLITE_CREATE_TABLE: case sqlite.SQLITE_DROP_TABLE:
      case sqlite.SQLITE_CREATE_VIEW: case sqlite.SQLITE_DROP_VIEW:
        sink.write.add(canon(first)); sink.ddl = true; break;
      case sqlite.SQLITE_CREATE_INDEX: case sqlite.SQLITE_DROP_INDEX: case sqlite.SQLITE_ALTER_TABLE:
        sink.write.add(canon(second)); sink.ddl = true; break;
      case sqlite.SQLITE_PRAGMA: sink.pragma = true; break;
      case sqlite.SQLITE_FUNCTION: sink.fns.add(second.toLowerCase()); break;
    }
    return decision;
  };
}

function openLikeWorker(path, readOnly, authorizer, sync = "OFF") {
  const db = new DatabaseSync(path, { readOnly, readBigInts: true, limits: { attach: 0, length: 4 * 1024 * 1024 } });
  db.exec("PRAGMA trusted_schema = OFF; PRAGMA temp_store = MEMORY");
  if (!readOnly) db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = ${sync}`);
  else db.exec("PRAGMA query_only = ON");
  if (authorizer) db.setAuthorizer(authorizer);
  return db;
}

// ---------- fixture ----------

const FIXTURE = `
create table parent(id integer primary key, name text);
create table child(id integer primary key, parent_id integer references parent(id) on delete cascade on update cascade, v text);
create table grandchild(id integer primary key, child_id integer references child(id) on delete cascade, v text);
create table restrictor(id integer primary key, parent_id integer references parent(id) on delete restrict);
create table t(id integer primary key, a text, b integer);
create table u(id integer primary key, t_id integer, c text);
create table tree(id integer primary key, pid integer);
create table ai(id integer primary key autoincrement, v text);
create table up(k text primary key, n integer);
create view vt as select a, b from t where b > 0;
insert into parent values (1,'p1'),(2,'p2'),(3,'p3');
insert into child values (1,1,'c1'),(2,1,'c2'),(3,2,'c3');
insert into grandchild values (1,1,'g1'),(2,3,'g2');
insert into t values (1,'a1',1),(2,'a2',2),(3,'a3',0),(4,'a4',4);
insert into u values (1,1,'u1'),(2,2,'u2');
insert into tree values (1,null),(2,1),(3,2);
insert into ai(v) values ('x'),('y');
insert into up values ('a',1),('b',2);
`;
let fixtureCount = 0;
function makeFixture() {
  const path = join(dir, `fx-${fixtureCount++}.db`);
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(FIXTURE);
  db.close();
  return path;
}

// ---------- ground truth by hashing ----------

function hash(rows) {
  return createHash("sha1").update(JSON.stringify(rows, (_k, v) =>
    typeof v === "bigint" ? `${v}n` : v instanceof Uint8Array ? Buffer.from(v).toString("hex") : v)).digest("hex");
}
function snapshot(path) {
  const db = new DatabaseSync(path, { readBigInts: true });
  const tables = new Map();
  for (const { name } of db.prepare("select name from sqlite_schema where type = 'table' order by name").all()) {
    tables.set(name.toLowerCase(), hash(db.prepare(`select * from "${name}" order by rowid`).all()));
  }
  const schema = hash(db.prepare("select type, name, tbl_name, sql from sqlite_schema order by type, name").all());
  db.close();
  return { tables, schema };
}
function diff(before, after) {
  const changed = new Set();
  for (const n of new Set([...before.tables.keys(), ...after.tables.keys()])) {
    if (before.tables.get(n) !== after.tables.get(n)) changed.add(n);
  }
  return { tables: changed, schema: before.schema !== after.schema };
}

// ---------- derivation rules (the smallest candidates) ----------

function fkGraph(path) {
  const db = openLikeWorker(path, true, plainAuthorizer(true));
  const graph = new Map();
  const names = db.prepare("select name from sqlite_schema where type = 'table'").all().map((r) => r.name);
  for (const child of names) {
    for (const fk of db.prepare(`pragma foreign_key_list("${child}")`).all()) {
      const actions = [String(fk.on_update), String(fk.on_delete)];
      if (actions.every((a) => a === "NO ACTION" || a === "RESTRICT")) continue;
      const parent = String(fk.table).toLowerCase();
      if (!graph.has(parent)) graph.set(parent, new Set());
      graph.get(parent).add(child.toLowerCase());
    }
  }
  db.close();
  return graph;
}

function applyRules(sink, graph) {
  const write = new Set(sink.write);
  const read = new Set(sink.read);
  const seen = [...write];
  const fkAdded = new Set();
  while (seen.length) {
    for (const child of graph.get(seen.pop()) ?? []) {
      if (!write.has(child)) { write.add(child); seen.push(child); fkAdded.add(child); }
    }
  }
  if (sink.raw?.some((r) => r[0] === sqlite.SQLITE_INSERT && canon(r[1]) !== "sqlite_schema")) write.add("sqlite_sequence");
  if (sink.raw?.some((r) => r[0] === sqlite.SQLITE_ANALYZE)) write.add("sqlite_stat1");
  const narrow = new Set(write);
  if (sink.ddl) write.add("*");
  if (sink.pragma) read.add("sqlite_schema");
  return { read, write, narrow, fkAdded, volatile: [...sink.fns].some((f) => VOLATILE_FUNCTIONS.has(f)) };
}

// ---------- formatting ----------

const fmtRaw = (raw) => raw.map(([a, f, s, d, src]) =>
  `${ACTION_NAMES.get(a) ?? a}(${[f, s, d].map((x) => (x === null ? "-" : x === "" ? "''" : x)).join(",")}${src ? `;in=${src}` : ""})`).join(" ");
const fmtSet = (s) => `{${[...s].sort().join(",")}}`;
const missing = (truth, derived) => [...truth].filter((x) => !derived.has(x) && !derived.has("*"));
const extra = (truth, derived) => [...derived].filter((x) => !truth.has(x) && x !== "*");

// ---------- read cases (truth written by hand) ----------

const READS = [
  ["R01", "select columns", "select a, b from t", ["t"]],
  ["R02", "count(*)", "select count(*) from t", ["t"]],
  ["R03", "select 1", "select 1 from t", ["t"]],
  ["R04", "exists", "select exists (select 1 from t) as e", ["t"]],
  ["R05", "join", "select t.a, u.c from t join u on u.t_id = t.id", ["t", "u"]],
  ["R06", "subquery in WHERE", "select a from t where id in (select t_id from u)", ["t", "u"]],
  ["R07", "correlated subquery", "select a from t where exists (select 1 from u where u.t_id = t.id)", ["t", "u"]],
  ["R08", "through a view", "select * from vt", ["t"]],
  ["R09", "CTE", "with c as (select id from t) select c.id, u.c from c join u on u.t_id = c.id", ["t", "u"]],
  ["R10", "recursive CTE over table", "with recursive anc(id, pid) as (select id, pid from tree where id = 3 union select tr.id, tr.pid from tree tr join anc on tr.id = anc.pid) select * from anc", ["tree"]],
  ["R11", "sqlite_schema", "select * from sqlite_schema", ["sqlite_schema"]],
  ["R12", "pragma table_info", "pragma table_info(t)", ["sqlite_schema"]],
  ["R13", "group by aggregate", "select b, count(*) n, sum(id) s from t group by b", ["t"]],
  ["R14", "rowid", "select rowid from t", ["t"]],
  ["R15", "mixed case name", "select a from T", ["t"]],
  ["R16", "schema-qualified", "select a from main.t", ["t"]],
  ["R17", "table-valued pragma", "select name from pragma_table_info('t')", ["sqlite_schema"]],
  ["R18", "reads sqlite_sequence", "select * from sqlite_sequence", ["sqlite_sequence"]],
  ["R19", "datetime('now')", "select datetime('now') as now", [], true],
  ["R20", "random()", "select random() as r", [], true],
];

// ---------- write cases (truth measured) ----------

const WRITES = [
  ["W01", "insert", "insert into t(a, b) values ('x', 1)"],
  ["W02", "update", "update t set b = b + 1 where id = 1"],
  ["W03", "delete", "delete from t where id = 1"],
  ["W04", "INSERT ... SELECT", "insert into u(t_id, c) select id, a from t"],
  ["W05", "UPDATE ... FROM", "update t set b = u.t_id from u where u.t_id = t.id"],
  ["W06", "DELETE with subquery", "delete from t where id in (select t_id from u)"],
  ["W07", "upsert", "insert into up(k, n) values ('a', 1) on conflict(k) do update set n = n + 1"],
  ["W08", "REPLACE INTO", "replace into up(k, n) values ('a', 5)"],
  ["W09", "ON DELETE CASCADE", "delete from parent where id = 1"],
  ["W10", "ON UPDATE CASCADE", "update parent set id = 100 where id = 2"],
  ["W11", "REPLACE INTO parent", "replace into parent(id, name) values (1, 'new')"],
  ["W12", "ALTER ... RENAME", "alter table t rename to t2"],
  ["W13", "ADD COLUMN", "alter table t add column z text"],
  ["W14", "DROP TABLE", "drop table u"],
  ["W15", "CREATE INDEX", "create index i_t_a on t(a)"],
  ["W16", "zero rows", "update t set b = 1 where id = 999"],
  ["W17", "AUTOINCREMENT insert", "insert into ai(v) values ('z')"],
  ["W18", "ANALYZE", "analyze"],
  ["W19", "DROP TABLE parent (FK cascade)", "drop table parent"],
  ["W20", "DROP VIEW", "drop view vt"],
  ["W21", "CREATE TABLE", "create table n(id integer primary key)"],
  ["W22", "REINDEX", "reindex"],
  ["W23", "delete all rows", "delete from t"],
  ["W24", "RETURNING", "insert into t(a, b) values ('r', 1) returning id"],
  ["W25", "ANALYZE again (stat1 exists)", "analyze", "analyze; insert into t(a, b) values ('n', 1), ('m', 2), ('o', 3)"],
  ["W26", "ANALYZE one table", "analyze t", "analyze; insert into t(a, b) values ('n', 1), ('m', 2), ('o', 3)"],
];

const DENIED = [
  ["D01", "CREATE TRIGGER", "create trigger tr after insert on t begin delete from u; end"],
  ["D02", "PRAGMA foreign_keys = OFF", "pragma foreign_keys = off"],
  ["D03", "ATTACH", "attach database ':memory:' as x"],
  ["D04", "CREATE TEMP TABLE", "create temp table tt(x)"],
];

// ---------- run ----------

console.log(`node ${process.version}, sqlite ${new DatabaseSync(":memory:").prepare("select sqlite_version() v").get().v}`);
{
  const p = makeFixture();
  const db = new DatabaseSync(p);
  console.log(`node:sqlite default foreign_keys = ${db.prepare("pragma foreign_keys").get().foreign_keys} (ON; the worker does not change it)`);
  db.close();
}
console.log(`authorizer action names seen: ${[...ACTION_NAMES.values()].length} (unique values: ${new Set(ACTION_NAMES.keys()).size})`);

const results = { reads: [], writes: [] };

console.log("\n=== READS (truth by hand; PASS when truth is a subset of the derived set) ===");
for (const [id, name, sql, truthList, vol] of READS) {
  const path = makeFixture();
  const sink = newSink(true);
  const db = openLikeWorker(path, true, recordingAuthorizer(true, sink));
  let error = null;
  try { db.prepare(sql).all(); } catch (e) { error = String(e.message); }
  db.close();
  const truth = new Set(truthList);
  const ruled = applyRules(sink, new Map());
  const rawMiss = missing(truth, sink.read);
  const ruledMiss = missing(truth, ruled.read);
  const volOk = vol ? ruled.volatile : true;
  results.reads.push({ id, name, truth, raw: sink.read, ruled: ruled.read, rawPass: !rawMiss.length, ruledPass: !ruledMiss.length && volOk });
  console.log(`${id} ${name}: ${sql}${error ? `\n  ERROR ${error}` : ""}`);
  console.log(`  callbacks: ${fmtRaw(sink.raw)}`);
  console.log(`  truth ${fmtSet(truth)}  raw ${fmtSet(sink.read)}${extra(truth, sink.read).length ? `  extra ${fmtSet(extra(truth, sink.read))}` : ""}  ruled ${fmtSet(ruled.read)}${vol ? `  volatile=${ruled.volatile}` : ""}`);
  console.log(`  raw ${rawMiss.length ? `MISS ${fmtSet(rawMiss)}` : "PASS"}  ruled ${ruledMiss.length || !volOk ? "MISS" : "PASS"}`);
}

let fkNeeded = 0, fkAddedTotal = 0;
console.log("\n=== WRITES (truth = tables whose contents hash changed, plus schema flag) ===");
for (const [id, name, sql, setup] of WRITES) {
  const path = makeFixture();
  if (setup) { const s = new DatabaseSync(path); s.exec(setup); s.close(); }
  const graph = fkGraph(path);
  const before = snapshot(path);
  const sink = newSink(true);
  const db = openLikeWorker(path, false, recordingAuthorizer(false, sink));
  let error = null;
  try { db.prepare(sql).run(); } catch (e) { error = String(e.message); }
  db.close();
  const after = snapshot(path);
  const truth = diff(before, after);
  const ruled = applyRules(sink, graph);
  const truthAll = new Set([...truth.tables, ...(truth.schema ? ["sqlite_schema"] : [])]);
  const rawMiss = missing(truthAll, sink.write);
  const ruledMiss = missing(truthAll, ruled.write);
  const narrowMiss = missing(truthAll, ruled.narrow);
  fkNeeded += missing(truthAll, sink.write).filter((x) => ruled.fkAdded.has(x)).length;
  fkAddedTotal += ruled.fkAdded.size;
  results.writes.push({
    id, name, truth: truthAll, raw: sink.write, ruled: ruled.write, narrow: ruled.narrow,
    rawPass: !rawMiss.length, ruledPass: !ruledMiss.length, narrowPass: !narrowMiss.length,
  });
  const verdict = (m) => (m.length ? `MISS ${fmtSet(m)}` : "PASS");
  console.log(`${id} ${name}: ${sql}${setup ? `   [setup: ${setup}]` : ""}${error ? `\n  ERROR ${error}` : ""}`);
  console.log(`  callbacks: ${fmtRaw(sink.raw)}`);
  console.log(`  truth ${fmtSet(truthAll)}  raw ${fmtSet(sink.write)}${extra(truthAll, sink.write).length ? `  extra ${fmtSet(extra(truthAll, sink.write))}` : ""}  ruled ${fmtSet(ruled.write)}`);
  console.log(`  raw ${verdict(rawMiss)}  ruled ${verdict(ruledMiss)}  ruled without the schema wildcard ${verdict(narrowMiss)}`);
}

console.log(`FK closure rule: closed ${fkNeeded} real misses, added ${fkAddedTotal} tables to write sets`);

console.log("\n=== DENIED BY THE ALLOW LIST (controls: the same statement must work with the allow list off) ===");
for (const [id, name, sql] of DENIED) {
  const denied = (() => {
    const db = openLikeWorker(makeFixture(), false, plainAuthorizer(false));
    try { db.prepare(sql).run(); return "allowed"; } catch (e) { return `denied (${e.errcode ?? e.message})`; } finally { db.close(); }
  })();
  const control = (() => {
    const db = openLikeWorker(makeFixture(), false, null);
    try { db.prepare(sql).run(); return "works"; } catch (e) { return `fails (${e.message})`; } finally { db.close(); }
  })();
  console.log(`${id} ${name}: allow list ${denied}; no authorizer ${control}`);
}

console.log("\n=== END TO END (each write case x each read case; stale = true overlap that the sets do not report) ===");
{
  const reads = results.reads.filter((r) => r.truth.size);
  let total = 0, expected = 0, rawStale = 0, ruledStale = 0, narrowStale = 0, rawOver = 0, ruledOver = 0, narrowOver = 0;
  const staleRaw = [], staleRuled = [], staleNarrow = [];
  const hit = (w, r) => w.has("*") || [...r].some((x) => w.has(x));
  for (const w of results.writes) {
    for (const r of reads) {
      total++;
      const want = [...r.truth].some((x) => w.truth.has(x));
      const rawHit = hit(w.raw, r.raw);
      const ruledHit = hit(w.ruled, r.ruled);
      const narrowHit = hit(w.narrow, r.ruled);
      if (want) expected++;
      if (want && !rawHit) { rawStale++; staleRaw.push(`${w.id}x${r.id}`); }
      if (want && !ruledHit) { ruledStale++; staleRuled.push(`${w.id}x${r.id}`); }
      if (want && !narrowHit) { narrowStale++; staleNarrow.push(`${w.id}x${r.id}`); }
      if (!want && narrowHit) narrowOver++;
      if (!want && rawHit) rawOver++;
      if (!want && ruledHit) ruledOver++;
    }
  }
  console.log(`pairs ${total}, true overlaps ${expected}`);
  console.log(`raw authorizer sets: stale ${rawStale} [${staleRaw.join(" ")}], needless invalidations ${rawOver}`);
  console.log(`with rules:          stale ${ruledStale} [${staleRuled.join(" ")}], needless invalidations ${ruledOver}`);
  console.log(`rules, no wildcard:  stale ${narrowStale} [${staleNarrow.join(" ")}], needless invalidations ${narrowOver}`);
}

console.log("\n=== SUMMARY TABLE ===");
for (const [label, rows] of [["reads", results.reads], ["writes", results.writes]]) {
  const rawFail = rows.filter((r) => !r.rawPass), ruledFail = rows.filter((r) => !r.ruledPass), narrowFail = rows.filter((r) => r.narrowPass === false);
  console.log(`${label}: ${rows.length} cases, raw PASS ${rows.length - rawFail.length} MISS ${rawFail.length} [${rawFail.map((r) => r.id).join(" ")}], ruled PASS ${rows.length - ruledFail.length} MISS ${ruledFail.length} [${ruledFail.map((r) => r.id).join(" ")}]${label === "writes" ? `, ruled without wildcard MISS ${narrowFail.length} [${narrowFail.map((r) => r.id).join(" ")}]` : ""}`);
}

// ---------- cost 1: capture ----------

function median(xs) { const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1]; }
function quantile(xs, q) { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; }
const us = (ns) => (ns / 1000).toFixed(2);

function benchCapture({ title, readOnly, sql, sync, perRound, rounds }) {
  const variants = ["none", "plain", "recording"];
  const conns = new Map();
  const sinks = new Map();
  for (const v of variants) {
    const path = makeFixture();
    const seed = new DatabaseSync(path);
    seed.exec("with recursive n(i) as (select 5 union all select i + 1 from n where i < 1000) insert into t select i, 'a' || i, i % 7 from n; insert into u select id + 10, id, 'u' || id from t");
    seed.close();
    const sink = newSink(false);
    sinks.set(v, sink);
    const db = openLikeWorker(path, readOnly, v === "none" ? null : v === "plain" ? plainAuthorizer(readOnly) : recordingAuthorizer(readOnly, sink), sync);
    conns.set(v, db);
  }
  const once = (db) => { const st = db.prepare(sql); return readOnly ? st.all() : st.run(); };
  for (const v of variants) for (let i = 0; i < 200; i++) once(conns.get(v));
  const samples = new Map(variants.map((v) => [v, []]));
  for (let r = 0; r < rounds; r++) {
    const order = variants.map((_, i) => variants[(i + r) % variants.length]);
    for (const v of order) {
      const db = conns.get(v), sink = sinks.get(v);
      const t0 = process.hrtime.bigint();
      for (let i = 0; i < perRound; i++) {
        if (v === "recording") { sink.read.clear(); sink.write.clear(); sink.fns.clear(); sink.ddl = false; sink.pragma = false; }
        once(db);
      }
      samples.get(v).push(Number(process.hrtime.bigint() - t0) / perRound);
    }
  }
  const base = median(samples.get("plain"));
  console.log(`${title}  (${rounds} rounds x ${perRound} statements, order rotated each round)`);
  for (const v of variants) {
    const s = samples.get(v);
    console.log(`  ${v.padEnd(9)} median ${us(median(s)).padStart(8)} us/stmt  p10 ${us(quantile(s, 0.1)).padStart(8)}  p90 ${us(quantile(s, 0.9)).padStart(8)}  min ${us(Math.min(...s)).padStart(8)}`);
  }
  const rec = median(samples.get("recording"));
  const ratio = [];
  for (let r = 0; r < rounds; r++) ratio.push(samples.get("recording")[r] - samples.get("plain")[r]);
  console.log(`  recording minus plain: median ${us(median(ratio))} us/stmt (paired by round), p10 ${us(quantile(ratio, 0.1))}, p90 ${us(quantile(ratio, 0.9))}; ratio of medians ${(rec / base).toFixed(3)}; callbacks per statement ${(sinks.get("recording").calls / (rounds * perRound + 200)).toFixed(1)}`);
  for (const db of conns.values()) db.close();
}

console.log("\n=== COST 1: per-statement time, plain allow list vs recording authorizer ===");
console.log("(prepare + execute on one open connection; authorizer runs at prepare, not per row)");
benchCapture({ title: "read: single table by key", readOnly: true, sql: "select a, b from t where id = 42", perRound: 2000, rounds: 21 });
benchCapture({ title: "read: join + subquery", readOnly: true, sql: "select t.a, u.c from t join u on u.t_id = t.id where t.id in (select t_id from u where id = 52)", perRound: 2000, rounds: 21 });
benchCapture({ title: "write: insert, synchronous=OFF", readOnly: false, sync: "OFF", sql: "insert into t(a, b) values ('x', 1)", perRound: 2000, rounds: 21 });
benchCapture({ title: "write: insert, synchronous=FULL (worker setting)", readOnly: false, sync: "FULL", sql: "insert into t(a, b) values ('x', 1)", perRound: 200, rounds: 15 });

{
  const path = makeFixture();
  const samples = [];
  for (let i = 0; i < 300; i++) {
    const t0 = process.hrtime.bigint();
    const db = openLikeWorker(path, true, plainAuthorizer(true));
    db.prepare("select a, b from t where id = 1").all();
    db.close();
    samples.push(Number(process.hrtime.bigint() - t0));
  }
  console.log(`context: one whole read request as the worker does it (open, pragmas, authorizer, prepare, run, close): median ${us(median(samples))} us, p10 ${us(quantile(samples, 0.1))}, p90 ${us(quantile(samples, 0.9))} (300 runs)`);
}

// ---------- cost 2: matching ----------

console.log("\n=== COST 2: find affected subscriptions (Map from table to Set of subscription ids) ===");
{
  let seed = 12345;
  const rng = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const TABLES = 50, SUBS = 10000;
  const names = Array.from({ length: TABLES }, (_, i) => `table_${i}`);
  const subs = Array.from({ length: SUBS }, () => {
    const k = 1 + Math.floor(rng() * 4), set = new Set();
    while (set.size < k) set.add(names[Math.floor(rng() * TABLES)]);
    return set;
  });
  const t0 = process.hrtime.bigint();
  const index = new Map();
  subs.forEach((set, id) => { for (const t of set) { if (!index.has(t)) index.set(t, new Set()); index.get(t).add(id); } });
  const buildNs = Number(process.hrtime.bigint() - t0);
  const affected = (writeSet) => {
    const out = new Set();
    for (const t of writeSet) { const ids = index.get(t); if (ids) for (const id of ids) out.add(id); }
    return out;
  };
  const mean = subs.reduce((a, s) => a + s.size, 0) / SUBS;
  console.log(`${SUBS} subscriptions, ${TABLES} tables, read sets 1 to 4 tables (mean ${mean.toFixed(2)}), uniform random; index build ${(buildNs / 1e6).toFixed(2)} ms`);
  for (const [label, ws, reps] of [
    ["write set of 1 table", [names[7]], 20000],
    ["write set of 3 tables", [names[7], names[8], names[9]], 20000],
    ["schema change (every subscription)", null, 500],
  ]) {
    const run = () => {
      const t = process.hrtime.bigint();
      const out = ws ? affected(ws) : new Set(subs.keys());
      return [Number(process.hrtime.bigint() - t), out.size];
    };
    for (let i = 0; i < 2000; i++) run();
    const times = []; let n = 0;
    for (let i = 0; i < reps; i++) { const [ns, size] = run(); times.push(ns); n = size; }
    console.log(`  ${label.padEnd(36)} affected ${String(n).padStart(5)}  median ${us(median(times)).padStart(9)} us  p99 ${us(quantile(times, 0.99)).padStart(9)} us  (${reps} runs)`);
  }
  const resub = [];
  for (let rep = 0; rep < 20000; rep++) {
    const id = Math.floor(rng() * SUBS), old = subs[id], next = new Set();
    const k = 1 + Math.floor(rng() * 4);
    while (next.size < k) next.add(names[Math.floor(rng() * TABLES)]);
    const t = process.hrtime.bigint();
    for (const x of old) index.get(x).delete(id);
    for (const x of next) index.get(x).add(id);
    resub.push(Number(process.hrtime.bigint() - t));
    subs[id] = next;
  }
  console.log(`  re-register one subscription's read set after a re-render: median ${us(median(resub))} us, p99 ${us(quantile(resub, 0.99))} us (20000 runs)`);
}
