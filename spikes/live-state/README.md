# Live state probe

A throwaway probe that asks whether the SQLite authorizer can tell the kernel which tables a read used and which tables a write changed. If it can, a browser view subscribed to an App can be refreshed only when a write touches a table its last render read.

It is a prototype. Read it, then write the product code against the design. Do not import from this directory.

## The question

Every App `sqlite` statement already passes through the authorizer in `packages/kernel/src/sqlite-worker.js`. The idea is to record, per statement, the tables the authorizer reports. A `query` gives a read set. An `exec` gives a write set. A view is stale when a write set meets the read set of its last render. If the authorizer misses a read or a write, a viewer sees stale data. So the question is completeness, and then cost.

## Commands

Node 26 or later. No dependencies. The probe copies the allow-list constants from the worker and opens `node:sqlite` the way the worker does.

| Command | What it does |
|---|---|
| `node spikes/live-state/probe.mjs` | Runs 20 read cases, 26 write cases, 4 denial controls, the end-to-end matrix and both benchmarks. About six seconds. It builds its fixtures in a temporary directory and removes it on exit. |

Setup that matters, as the worker has it. Reads use a read-only connection with `PRAGMA query_only = ON`. Both connections set `readBigInts`, `limits.attach` 0 and `trusted_schema` OFF. `node:sqlite` turns foreign keys ON by default (`pragma foreign_keys` returns 1), and the worker does not change that. The allow list denies `PRAGMA foreign_keys`, so an App cannot turn them off. SQLite here is 3.53.4.

## How the cases were judged

- A read case has a hand-written truth, the tables the statement depends on. PASS means the truth is a subset of the derived read set.
- A write case has a measured truth. The probe hashes the full contents of every table before and after the statement. The true write set is every table whose hash changed, including a table that appeared or disappeared. `sqlite_schema` counts as changed when its rows changed.
- A MISS is a table in the truth that is not in the derived set. Extra tables are over-reporting. They are allowed and are listed in the output as `extra`.
- Each case has two columns. **raw** is the set built only from the authorizer callbacks, with names lowercased and `sqlite_master`, `sqlite_temp_master` and `sqlite_temp_schema` all mapped to `sqlite_schema`. **rules** adds the small rules listed in the conclusion.
- The end-to-end matrix pairs every write case with every read case. A pair is stale when the truths overlap and the derived sets do not.

## Results

Reads, 20 cases. Raw passes 18 and misses 2. With rules, all 20 pass.

| Case | Truth | Raw | Notes |
|---|---|---|---|
| R01 to R07 | `t` or `t,u` | PASS | Plain select, `count(*)`, `select 1`, `exists`, join, subquery in WHERE, correlated subquery. |
| R08 through a view | `t` | PASS | Reports `t` and also `vt`. The `t` reads carry the view name as the fifth argument. |
| R09 CTE | `t,u` | PASS | |
| R10 recursive CTE | `tree` | PASS | Also fires a `RECURSIVE` callback with no table. |
| R11 `sqlite_schema` | `sqlite_schema` | PASS | The authorizer reports the name `sqlite_master` for every spelling. |
| R12 `pragma table_info(t)` | `sqlite_schema` | **MISS** | Only a `PRAGMA` callback fires. No table is read. |
| R13 aggregate | `t` | PASS | |
| R14 `select rowid` | `t` | PASS | |
| R15 `from T`, R16 `from main.t` | `t` | PASS | The authorizer reports the declared name, `t`. |
| R17 `pragma_table_info('t')` | `sqlite_schema` | **MISS** | Reports the virtual table `pragma_table_info` and a `PRAGMA` callback. |
| R18 `sqlite_sequence` | `sqlite_sequence` | PASS | |
| R19 `datetime('now')`, R20 `random()` | none | PASS | No table is read. The `FUNCTION` callback names the function, so the statement can be marked volatile. |

Writes, 26 cases. Raw passes 23 and misses 3. With rules, all 26 pass. Without the schema wildcard, 25 pass.

| Case | Truth | Raw | Notes |
|---|---|---|---|
| W01 to W08, W23, W24 | the one table | PASS | Insert, update, delete, `INSERT ... SELECT`, `UPDATE ... FROM`, `DELETE` with subquery, upsert, `REPLACE INTO`, delete of all rows, `RETURNING`. |
| W09 `ON DELETE CASCADE` | `parent,child,grandchild` | PASS | The authorizer reports `DELETE` on each cascaded table. SQLite compiles the cascade into the statement. |
| W10 `ON UPDATE CASCADE` | `parent,child` | PASS | Reports `UPDATE` on `child`. |
| W11 `REPLACE INTO parent` | `parent,child,grandchild` | PASS | The replaced row cascades and is reported. |
| W12 `ALTER TABLE t RENAME TO t2` | `t,t2,sqlite_schema` | **MISS `t2`** | Reports only the old name `t`. |
| W13 `ADD COLUMN` | `t,sqlite_schema` | PASS | |
| W14 `DROP TABLE u`, W19 `DROP TABLE parent` | the table, cascaded tables, `sqlite_schema` | PASS | The drop reports `DELETE` on the cascaded children. |
| W15 `CREATE INDEX` | `sqlite_schema` | PASS | Over-reports `t` and the index name. |
| W16 zero rows, W05 no-op update | none | PASS | Over-reports `t`. |
| W17 `AUTOINCREMENT` insert | `ai,sqlite_sequence` | **MISS `sqlite_sequence`** | The internal write to `sqlite_sequence` fires no callback. |
| W18 `ANALYZE` first run | `sqlite_stat1,sqlite_schema` | PASS | Only because the first run creates `sqlite_stat1`, which is reported as `CREATE_TABLE`. |
| W25 `ANALYZE` again | `sqlite_stat1` | **MISS `sqlite_stat1`** | Reports `ANALYZE` per user table, never `sqlite_stat1`. |
| W26 `ANALYZE t` | `sqlite_stat1` | PASS | Reports `DELETE` on `sqlite_stat1`. |
| W20 `DROP VIEW`, W21 `CREATE TABLE`, W22 `REINDEX` | schema or none | PASS | |

Denial controls. `CREATE TRIGGER`, `PRAGMA foreign_keys = OFF`, `ATTACH` and `CREATE TEMP TABLE` are all denied by the allow list. Without the allow list the first, second and fourth run. `ATTACH` fails because `limits.attach` is 0. So no hidden write channel through triggers, no way to turn off cascades, and no second database.

End to end, 468 pairs, 137 true overlaps. Raw sets leave 17 stale. Sixteen come from the two schema-reading cases, R12 and R17, after any DDL or `ANALYZE`. One is W17 against R18, a reader of `sqlite_sequence`. With the rules there are 0 stale pairs. The rules add needless invalidations, 82 raw and 149 with the wildcard, because a schema change then hits every subscription. Without the wildcard it is 88 and still 0 stale.

## Cost

Both are microbenchmarks on one laptop. They show an order of magnitude, not a budget.

**Capture.** Three connections, one per variant (no authorizer, the plain allow list, the recording authorizer), opened on identical files. The probe times 2,000 statements per variant per round, 21 rounds, with the order rotated each round. Each statement is `prepare` plus execute. The recording variant also clears its sets each statement, and that is inside the time. The table gives the median per-statement time, and the last column is the median of the per-round difference between recording and plain.

| Statement | Plain | Recording | Recording minus plain (p10 to p90) | Authorizer callbacks |
|---|---|---|---|---|
| Read by key, one table | 3.63 us | 3.81 us | +0.17 us (-0.67 to +1.11) | 4 |
| Read, join and subquery | 21.26 us | 21.48 us | +0.24 us (-0.90 to +0.85) | 9 |
| Insert, `synchronous=OFF` | 5.76 us | 6.25 us | +0.49 us (+0.09 to +0.74) | 1 |
| Insert, `synchronous=FULL` | 31.15 us | 32.38 us | +0.42 us (-7.21 to +1.64) | 1 |

What limits it. The authorizer runs once per callback at prepare time, never per row, so the cost scales with the number of callbacks and not with result size. Recording adds well under 1 us per statement, with no clear trend per callback. The spread across rounds (a few tenths of a microsecond) is as large as the difference, so read the difference as "under about 1 us". Earlier runs of the same code gave 0.06 to 0.47 us for the single-table read and -0.05 to 1.58 us for the join. The `FULL` row on macOS uses a plain `fsync`, which is much cheaper than a real flush on Linux with a disk, so its numbers say nothing about commit cost there. For scale, one whole read request as the worker does it (open the database, set pragmas, install the authorizer, prepare, run, close) took a median of 185.5 us over 300 runs. The recording cost is under 0.3 percent of that. This does not measure the cost of shipping the sets to the browser or of re-rendering.

**Matching.** 10,000 subscriptions, 50 tables, read sets of 1 to 4 tables (mean 2.5) drawn uniformly, a `Map` from table name to a `Set` of subscription ids, seeded random numbers. The probe runs 2,000 warm-up lookups and then 20,000 timed ones, and takes the union of the ids into a `Set`.

| Operation | Affected | Median | p99 |
|---|---|---|---|
| Write set of 1 table | 491 | 4.13 us | 5.42 us |
| Write set of 3 tables | 1,408 | 13.83 us | 39.04 us |
| Schema change, every subscription (500 runs) | 10,000 | 224.54 us | 272.96 us |
| Re-register one read set after a re-render | n/a | 0.29 us | 0.75 us |

Building the index took 1.64 ms once. What limits it. The time follows the size of the union, roughly 8 to 22 ns per affected id, not the number of subscriptions. The distribution is uniform, so no table is hot. A real app has a few hot tables and a longer affected list for them. The timing leaves out the cost of notifying 491 browsers, which will be larger than finding them.

## Conclusion

The authorizer is nearly complete, and it is not complete as it stands. Reads miss only schema-only reads. Writes miss three things, and each has a one-line rule. After these rules the end-to-end matrix has 0 stale pairs out of 137 true overlaps.

| Miss | Cause | Smallest rule |
|---|---|---|
| `pragma table_info(t)` and `pragma_table_info('t')` (R12, R17) | A `PRAGMA` callback fires and no table is read. | A `PRAGMA` callback adds `sqlite_schema` to the read set. A DDL write already reports `sqlite_schema` (it fires `INSERT`, `UPDATE` or `DELETE` on `sqlite_master`), so no other change is needed. |
| `AUTOINCREMENT` insert (W17) | The write to `sqlite_sequence` fires no callback. | An `INSERT` on a user table adds `sqlite_sequence` to the write set. It over-reports, but only a reader of `sqlite_sequence` is affected. |
| `ANALYZE` when `sqlite_stat1` exists (W25) | Reports `ANALYZE` per user table and never `sqlite_stat1`. | An `ANALYZE` callback adds `sqlite_stat1`. |
| `ALTER TABLE ... RENAME` (W12) | Reports the old name only. The new name `t2` changes and is not reported. | Treat any DDL as touching every subscription. This is the only miss that needs the wildcard. Without it, no live read set holds `t2`, so no pair goes stale. A subscription whose last render failed with "no such table" would, so the narrow alternative is to give every failed render the read set `{sqlite_schema}`. |

What the probe settled, and what it did not.

- **Cascades need no rule.** The cascade rule from `foreign_key_list` that the question suggested closed 0 misses. SQLite compiles the cascade into the parent statement and the authorizer reports every `DELETE` and `UPDATE` on the cascaded tables, including `DROP TABLE` and `REPLACE INTO`. The closure rule only added `grandchild` to W10, which did not change. Do not build it. Keep the control, which is W09 to W11 and W19.
- **Volatile reads.** A statement that calls `datetime`, `random`, `changes`, `last_insert_rowid` or similar has no table to track. The `FUNCTION` callback names it, so the kernel can mark that subscription as always stale or refresh it on a timer. This is a product call.
- **Views.** A read through a view reports both the view and the base tables. A change to the view definition is a schema change and falls under the wildcard.
- **Over-reporting is common.** `CREATE INDEX`, `REINDEX`, `ANALYZE`, no-op updates and zero-row statements all report tables that did not change. That is safe. It costs a refresh.
- **Transactions.** The worker opens a connection per request and closes it, so `BEGIN` cannot outlive a request. If the kernel ever batches statements, record the write set at commit and drop it on rollback. The probe did not test that.
- **Not covered.** One SQLite version, one fixture, one machine. Only `INTEGER PRIMARY KEY` rowid tables, no `WITHOUT ROWID`, no generated columns, no full-text or other virtual tables (`CREATE VIRTUAL TABLE` is denied by the allow list). Hashing whole tables is the oracle, so a statement that rewrites a row to the same bytes counts as unchanged. The kernel's real wiring, where the sets cross the worker boundary, was not built here.

## Output

The real output of `node spikes/live-state/probe.mjs` on node v26.7.0, macOS. Timings change from run to run.

```text
node v26.7.0, sqlite 3.53.4
node:sqlite default foreign_keys = 1 (ON; the worker does not change it)
authorizer action names seen: 33 (unique values: 33)

=== READS (truth by hand; PASS when truth is a subset of the derived set) ===
R01 select columns: select a, b from t
  callbacks: SELECT(-,-,-) READ(t,a,main) READ(t,b,main)
  truth {t}  raw {t}  ruled {t}
  raw PASS  ruled PASS
R02 count(*): select count(*) from t
  callbacks: SELECT(-,-,-) FUNCTION(-,count,-) READ(t,'',-)
  truth {t}  raw {t}  ruled {t}
  raw PASS  ruled PASS
R03 select 1: select 1 from t
  callbacks: SELECT(-,-,-) READ(t,'',-)
  truth {t}  raw {t}  ruled {t}
  raw PASS  ruled PASS
R04 exists: select exists (select 1 from t) as e
  callbacks: SELECT(-,-,-) SELECT(-,-,-) READ(t,'',-)
  truth {t}  raw {t}  ruled {t}
  raw PASS  ruled PASS
R05 join: select t.a, u.c from t join u on u.t_id = t.id
  callbacks: SELECT(-,-,-) READ(t,a,main) READ(u,c,main) READ(u,t_id,main) READ(t,id,main)
  truth {t,u}  raw {t,u}  ruled {t,u}
  raw PASS  ruled PASS
R06 subquery in WHERE: select a from t where id in (select t_id from u)
  callbacks: SELECT(-,-,-) READ(t,a,main) READ(u,t_id,main) READ(t,id,main) SELECT(-,-,-)
  truth {t,u}  raw {t,u}  ruled {t,u}
  raw PASS  ruled PASS
R07 correlated subquery: select a from t where exists (select 1 from u where u.t_id = t.id)
  callbacks: SELECT(-,-,-) READ(t,a,main) READ(u,t_id,main) READ(t,id,main)
  truth {t,u}  raw {t,u}  ruled {t,u}
  raw PASS  ruled PASS
R08 through a view: select * from vt
  callbacks: SELECT(-,-,-) READ(t,a,main;in=vt) READ(t,b,main;in=vt) READ(t,b,main;in=vt) READ(vt,a,main) READ(vt,b,main) SELECT(-,-,-;in=vt)
  truth {t}  raw {t,vt}  extra {vt}  ruled {t,vt}
  raw PASS  ruled PASS
R09 CTE: with c as (select id from t) select c.id, u.c from c join u on u.t_id = c.id
  callbacks: SELECT(-,-,-) READ(t,id,main;in=c) READ(u,c,main) READ(u,t_id,main) SELECT(-,-,-;in=c) READ(t,'',-)
  truth {t,u}  raw {t,u}  ruled {t,u}
  raw PASS  ruled PASS
R10 recursive CTE over table: with recursive anc(id, pid) as (select id, pid from tree where id = 3 union select tr.id, tr.pid from tree tr join anc on tr.id = anc.pid) select * from anc
  callbacks: SELECT(-,-,-) READ(tree,id,main;in=anc) READ(tree,pid,main;in=anc) READ(tree,id,main;in=anc) READ(tree,id,main;in=anc) READ(tree,pid,main;in=anc) READ(tree,id,main;in=anc) SELECT(-,-,-;in=anc) RECURSIVE(-,-,-;in=anc) SELECT(-,-,-;in=anc) SELECT(-,-,-;in=anc)
  truth {tree}  raw {tree}  ruled {tree}
  raw PASS  ruled PASS
R11 sqlite_schema: select * from sqlite_schema
  callbacks: SELECT(-,-,-) READ(sqlite_master,type,main) READ(sqlite_master,name,main) READ(sqlite_master,tbl_name,main) READ(sqlite_master,rootpage,main) READ(sqlite_master,sql,main)
  truth {sqlite_schema}  raw {sqlite_schema}  ruled {sqlite_schema}
  raw PASS  ruled PASS
R12 pragma table_info: pragma table_info(t)
  callbacks: PRAGMA(table_info,t,-)
  truth {sqlite_schema}  raw {}  ruled {sqlite_schema}
  raw MISS {sqlite_schema}  ruled PASS
R13 group by aggregate: select b, count(*) n, sum(id) s from t group by b
  callbacks: SELECT(-,-,-) READ(t,b,main) FUNCTION(-,count,-) FUNCTION(-,sum,-) READ(t,id,main) READ(t,b,main)
  truth {t}  raw {t}  ruled {t}
  raw PASS  ruled PASS
R14 rowid: select rowid from t
  callbacks: SELECT(-,-,-) READ(t,id,main) READ(t,'',-)
  truth {t}  raw {t}  ruled {t}
  raw PASS  ruled PASS
R15 mixed case name: select a from T
  callbacks: SELECT(-,-,-) READ(t,a,main)
  truth {t}  raw {t}  ruled {t}
  raw PASS  ruled PASS
R16 schema-qualified: select a from main.t
  callbacks: SELECT(-,-,-) READ(t,a,main)
  truth {t}  raw {t}  ruled {t}
  raw PASS  ruled PASS
R17 table-valued pragma: select name from pragma_table_info('t')
  callbacks: SELECT(-,-,-) READ(pragma_table_info,name,main) PRAGMA(table_info,t,-)
  truth {sqlite_schema}  raw {pragma_table_info}  extra {pragma_table_info}  ruled {pragma_table_info,sqlite_schema}
  raw MISS {sqlite_schema}  ruled PASS
R18 reads sqlite_sequence: select * from sqlite_sequence
  callbacks: SELECT(-,-,-) READ(sqlite_sequence,name,main) READ(sqlite_sequence,seq,main)
  truth {sqlite_sequence}  raw {sqlite_sequence}  ruled {sqlite_sequence}
  raw PASS  ruled PASS
R19 datetime('now'): select datetime('now') as now
  callbacks: SELECT(-,-,-) FUNCTION(-,datetime,-)
  truth {}  raw {}  ruled {}  volatile=true
  raw PASS  ruled PASS
R20 random(): select random() as r
  callbacks: SELECT(-,-,-) FUNCTION(-,random,-)
  truth {}  raw {}  ruled {}  volatile=true
  raw PASS  ruled PASS

=== WRITES (truth = tables whose contents hash changed, plus schema flag) ===
W01 insert: insert into t(a, b) values ('x', 1)
  callbacks: INSERT(t,-,main)
  truth {t}  raw {t}  ruled {sqlite_sequence,t}
  raw PASS  ruled PASS  ruled without the schema wildcard PASS
W02 update: update t set b = b + 1 where id = 1
  callbacks: READ(t,b,main) UPDATE(t,b,main) READ(t,id,main)
  truth {t}  raw {t}  ruled {t}
  raw PASS  ruled PASS  ruled without the schema wildcard PASS
W03 delete: delete from t where id = 1
  callbacks: DELETE(t,-,main) READ(t,id,main)
  truth {t}  raw {t}  ruled {t}
  raw PASS  ruled PASS  ruled without the schema wildcard PASS
W04 INSERT ... SELECT: insert into u(t_id, c) select id, a from t
  callbacks: INSERT(u,-,main) SELECT(-,-,-) READ(t,id,main) READ(t,a,main)
  truth {u}  raw {u}  ruled {sqlite_sequence,u}
  raw PASS  ruled PASS  ruled without the schema wildcard PASS
W05 UPDATE ... FROM: update t set b = u.t_id from u where u.t_id = t.id
  callbacks: UPDATE(t,b,main) SELECT(-,-,-) READ(u,t_id,main) READ(u,t_id,main) READ(t,id,main) READ(t,'',-)
  truth {}  raw {t}  extra {t}  ruled {t}
  raw PASS  ruled PASS  ruled without the schema wildcard PASS
W06 DELETE with subquery: delete from t where id in (select t_id from u)
  callbacks: DELETE(t,-,main) READ(u,t_id,main) READ(t,id,main) SELECT(-,-,-)
  truth {t}  raw {t}  ruled {t}
  raw PASS  ruled PASS  ruled without the schema wildcard PASS
W07 upsert: insert into up(k, n) values ('a', 1) on conflict(k) do update set n = n + 1
  callbacks: INSERT(up,-,main) READ(up,k,main) READ(up,n,main) UPDATE(up,n,main)
  truth {up}  raw {up}  ruled {sqlite_sequence,up}
  raw PASS  ruled PASS  ruled without the schema wildcard PASS
W08 REPLACE INTO: replace into up(k, n) values ('a', 5)
  callbacks: INSERT(up,-,main)
  truth {up}  raw {up}  ruled {sqlite_sequence,up}
  raw PASS  ruled PASS  ruled without the schema wildcard PASS
W09 ON DELETE CASCADE: delete from parent where id = 1
  callbacks: DELETE(parent,-,main) READ(parent,id,main) READ(restrictor,parent_id,main) READ(child,parent_id,main) SELECT(-,-,-) READ(parent,id,main) READ(restrictor,parent_id,main) DELETE(child,-,main) READ(parent,id,main) READ(child,parent_id,main) READ(parent,id,main) READ(grandchild,child_id,main) DELETE(grandchild,-,main) READ(child,id,main) READ(grandchild,child_id,main) READ(child,id,main)
  truth {child,grandchild,parent}  raw {child,grandchild,parent}  ruled {child,grandchild,parent}
  raw PASS  ruled PASS  ruled without the schema wildcard PASS
W10 ON UPDATE CASCADE: update parent set id = 100 where id = 2
  callbacks: UPDATE(parent,id,main) READ(parent,id,main) READ(restrictor,parent_id,main) READ(child,parent_id,main) READ(restrictor,parent_id,main) READ(child,parent_id,main) READ(parent,id,main) READ(parent,id,main) READ(parent,id,main) UPDATE(child,parent_id,main) READ(parent,id,main) READ(child,parent_id,main) READ(parent,id,main) READ(parent,id,main)
  truth {child,parent}  raw {child,parent}  ruled {child,grandchild,parent}
  raw PASS  ruled PASS  ruled without the schema wildcard PASS
W11 REPLACE INTO parent: replace into parent(id, name) values (1, 'new')
  callbacks: INSERT(parent,-,main) READ(restrictor,parent_id,main) READ(child,parent_id,main) SELECT(-,-,-) READ(parent,id,main) READ(restrictor,parent_id,main) DELETE(child,-,main) READ(parent,id,main) READ(child,parent_id,main) READ(parent,id,main) READ(grandchild,child_id,main) DELETE(grandchild,-,main) READ(child,id,main) READ(grandchild,child_id,main) READ(child,id,main) READ(restrictor,parent_id,main) READ(child,parent_id,main)
  truth {child,grandchild,parent}  raw {child,grandchild,parent}  ruled {child,grandchild,parent,sqlite_sequence}
  raw PASS  ruled PASS  ruled without the schema wildcard PASS
W12 ALTER ... RENAME: alter table t rename to t2
  callbacks: ALTER_TABLE(main,t,-) FUNCTION(-,sqlite_rename_table,-) READ(sqlite_master,type,main) READ(sqlite_master,name,main) READ(sqlite_master,sql,main) UPDATE(sqlite_master,sql,main) READ(sqlite_master,type,main) READ(sqlite_master,tbl_name,main) FUNCTION(-,like,-) READ(sqlite_master,name,main) UPDATE(sqlite_master,tbl_name,main) READ(sqlite_master,type,main) FUNCTION(-,like,-) READ(sqlite_master,name,main) READ(sqlite_master,type,main) FUNCTION(-,substr,-) READ(sqlite_master,name,main) READ(sqlite_master,name,main) UPDATE(sqlite_master,name,main) READ(sqlite_master,tbl_name,main) READ(sqlite_master,type,main) READ(sqlite_master,type,main) READ(sqlite_master,type,main) UPDATE(sqlite_sequence,name,main) READ(sqlite_sequence,name,main) FUNCTION(-,sqlite_rename_table,-) READ(sqlite_temp_master,type,temp) READ(sqlite_temp_master,name,temp) READ(sqlite_temp_master,sql,temp) UPDATE(sqlite_temp_master,sql,temp) READ(sqlite_temp_master,tbl_name,temp) FUNCTION(-,sqlite_rename_test,-) READ(sqlite_temp_master,sql,temp) READ(sqlite_temp_master,type,temp) READ(sqlite_temp_master,name,temp) READ(sqlite_temp_master,tbl_name,temp) UPDATE(sqlite_temp_master,tbl_name,temp) READ(sqlite_temp_master,type,temp) SELECT(-,-,-) FUNCTION(-,like,-) READ(sqlite_master,name,main) FUNCTION(-,like,-) READ(sqlite_master,sql,main) FUNCTION(-,sqlite_rename_test,-) READ(sqlite_master,sql,main) READ(sqlite_master,type,main) READ(sqlite_master,name,main) SELECT(-,-,-) FUNCTION(-,like,-) READ(sqlite_temp_master,name,temp) FUNCTION(-,like,-) READ(sqlite_temp_master,sql,temp) FUNCTION(-,sqlite_rename_test,-) READ(sqlite_temp_master,sql,temp) READ(sqlite_temp_master,type,temp) READ(sqlite_temp_master,name,temp)
  truth {sqlite_schema,t,t2}  raw {sqlite_schema,sqlite_sequence,t}  extra {sqlite_sequence}  ruled {*,sqlite_schema,sqlite_sequence,t}
  raw MISS {t2}  ruled PASS  ruled without the schema wildcard MISS {t2}
W13 ADD COLUMN: alter table t add column z text
  callbacks: ALTER_TABLE(main,t,-) FUNCTION(-,printf,-) READ(sqlite_master,sql,main) FUNCTION(-,substr,-) READ(sqlite_master,sql,main) FUNCTION(-,length,-) FUNCTION(-,printf,-) READ(sqlite_master,sql,main) UPDATE(sqlite_master,sql,main) READ(sqlite_master,type,main) READ(sqlite_master,name,main)
  truth {sqlite_schema,t}  raw {sqlite_schema,t}  ruled {*,sqlite_schema,t}
  raw PASS  ruled PASS  ruled without the schema wildcard PASS
W14 DROP TABLE: drop table u
  callbacks: DELETE(sqlite_master,-,main) DROP_TABLE(u,-,main) DELETE(u,-,main) DELETE(sqlite_master,-,main) READ(sqlite_master,tbl_name,main) READ(sqlite_master,type,main) UPDATE(sqlite_master,rootpage,main) READ(sqlite_master,rootpage,main)
  truth {sqlite_schema,u}  raw {sqlite_schema,u}  ruled {*,sqlite_schema,u}
  raw PASS  ruled PASS  ruled without the schema wildcard PASS
W15 CREATE INDEX: create index i_t_a on t(a)
  callbacks: INSERT(sqlite_master,-,main) CREATE_INDEX(i_t_a,t,main) READ(t,a,main) INSERT(sqlite_master,-,main) REINDEX(i_t_a,-,main)
  truth {sqlite_schema}  raw {i_t_a,sqlite_schema,t}  extra {i_t_a,t}  ruled {*,i_t_a,sqlite_schema,t}
  raw PASS  ruled PASS  ruled without the schema wildcard PASS
W16 zero rows: update t set b = 1 where id = 999
  callbacks: UPDATE(t,b,main) READ(t,id,main)
  truth {}  raw {t}  extra {t}  ruled {t}
  raw PASS  ruled PASS  ruled without the schema wildcard PASS
W17 AUTOINCREMENT insert: insert into ai(v) values ('z')
  callbacks: INSERT(ai,-,main)
  truth {ai,sqlite_sequence}  raw {ai}  ruled {ai,sqlite_sequence}
  raw MISS {sqlite_sequence}  ruled PASS  ruled without the schema wildcard PASS
W18 ANALYZE: analyze
  callbacks: INSERT(sqlite_master,-,main) CREATE_TABLE(sqlite_stat1,-,main) UPDATE(sqlite_master,type,main) UPDATE(sqlite_master,name,main) UPDATE(sqlite_master,tbl_name,main) UPDATE(sqlite_master,rootpage,main) UPDATE(sqlite_master,sql,main) READ(sqlite_master,ROWID,main) ANALYZE(up,-,main) ANALYZE(u,-,main) ANALYZE(restrictor,-,main) ANALYZE(ai,-,main) ANALYZE(parent,-,main) ANALYZE(t,-,main) ANALYZE(child,-,main) ANALYZE(tree,-,main) ANALYZE(grandchild,-,main) SELECT(-,-,-) READ(sqlite_stat1,tbl,main) READ(sqlite_stat1,idx,main) READ(sqlite_stat1,stat,main)
  truth {sqlite_schema,sqlite_stat1}  raw {ai,child,grandchild,parent,restrictor,sqlite_schema,sqlite_stat1,t,tree,u,up}  extra {ai,child,grandchild,parent,restrictor,t,tree,u,up}  ruled {*,ai,child,grandchild,parent,restrictor,sqlite_schema,sqlite_stat1,t,tree,u,up}
  raw PASS  ruled PASS  ruled without the schema wildcard PASS
W19 DROP TABLE parent (FK cascade): drop table parent
  callbacks: DELETE(sqlite_master,-,main) DROP_TABLE(parent,-,main) DELETE(parent,-,main) DELETE(parent,-,main) READ(restrictor,parent_id,main) READ(child,parent_id,main) SELECT(-,-,-) READ(parent,id,main) READ(restrictor,parent_id,main) DELETE(child,-,main) READ(parent,id,main) READ(child,parent_id,main) READ(parent,id,main) READ(grandchild,child_id,main) DELETE(grandchild,-,main) READ(child,id,main) READ(grandchild,child_id,main) READ(child,id,main) DELETE(sqlite_master,-,main) READ(sqlite_master,tbl_name,main) READ(sqlite_master,type,main) UPDATE(sqlite_master,rootpage,main) READ(sqlite_master,rootpage,main)
  truth {child,grandchild,parent,sqlite_schema}  raw {child,grandchild,parent,sqlite_schema}  ruled {*,child,grandchild,parent,sqlite_schema}
  raw PASS  ruled PASS  ruled without the schema wildcard PASS
W20 DROP VIEW: drop view vt
  callbacks: DELETE(sqlite_master,-,main) DROP_VIEW(vt,-,main) DELETE(vt,-,main) DELETE(sqlite_master,-,main) READ(sqlite_master,tbl_name,main) READ(sqlite_master,type,main)
  truth {sqlite_schema}  raw {sqlite_schema,vt}  extra {vt}  ruled {*,sqlite_schema,vt}
  raw PASS  ruled PASS  ruled without the schema wildcard PASS
W21 CREATE TABLE: create table n(id integer primary key)
  callbacks: INSERT(sqlite_master,-,main) CREATE_TABLE(n,-,main) UPDATE(sqlite_master,type,main) UPDATE(sqlite_master,name,main) UPDATE(sqlite_master,tbl_name,main) UPDATE(sqlite_master,rootpage,main) UPDATE(sqlite_master,sql,main) READ(sqlite_master,ROWID,main)
  truth {n,sqlite_schema}  raw {n,sqlite_schema}  ruled {*,n,sqlite_schema}
  raw PASS  ruled PASS  ruled without the schema wildcard PASS
W22 REINDEX: reindex
  callbacks: REINDEX(sqlite_autoindex_up_1,-,main)
  truth {}  raw {sqlite_autoindex_up_1}  extra {sqlite_autoindex_up_1}  ruled {sqlite_autoindex_up_1}
  raw PASS  ruled PASS  ruled without the schema wildcard PASS
W23 delete all rows: delete from t
  callbacks: DELETE(t,-,main)
  truth {t}  raw {t}  ruled {t}
  raw PASS  ruled PASS  ruled without the schema wildcard PASS
W24 RETURNING: insert into t(a, b) values ('r', 1) returning id
  callbacks: INSERT(t,-,main) READ(t,id,main)
  truth {t}  raw {t}  ruled {sqlite_sequence,t}
  raw PASS  ruled PASS  ruled without the schema wildcard PASS
W25 ANALYZE again (stat1 exists): analyze   [setup: analyze; insert into t(a, b) values ('n', 1), ('m', 2), ('o', 3)]
  callbacks: ANALYZE(up,-,main) ANALYZE(u,-,main) ANALYZE(restrictor,-,main) ANALYZE(ai,-,main) ANALYZE(parent,-,main) ANALYZE(t,-,main) ANALYZE(child,-,main) ANALYZE(tree,-,main) ANALYZE(grandchild,-,main) SELECT(-,-,-) READ(sqlite_stat1,tbl,main) READ(sqlite_stat1,idx,main) READ(sqlite_stat1,stat,main)
  truth {sqlite_stat1}  raw {ai,child,grandchild,parent,restrictor,t,tree,u,up}  extra {ai,child,grandchild,parent,restrictor,t,tree,u,up}  ruled {ai,child,grandchild,parent,restrictor,sqlite_stat1,t,tree,u,up}
  raw MISS {sqlite_stat1}  ruled PASS  ruled without the schema wildcard PASS
W26 ANALYZE one table: analyze t   [setup: analyze; insert into t(a, b) values ('n', 1), ('m', 2), ('o', 3)]
  callbacks: DELETE(sqlite_stat1,-,main) READ(sqlite_stat1,tbl,main) ANALYZE(t,-,main) SELECT(-,-,-) READ(sqlite_stat1,tbl,main) READ(sqlite_stat1,idx,main) READ(sqlite_stat1,stat,main)
  truth {sqlite_stat1}  raw {sqlite_stat1,t}  extra {t}  ruled {sqlite_stat1,t}
  raw PASS  ruled PASS  ruled without the schema wildcard PASS
FK closure rule: closed 0 real misses, added 1 tables to write sets

=== DENIED BY THE ALLOW LIST (controls: the same statement must work with the allow list off) ===
D01 CREATE TRIGGER: allow list denied (23); no authorizer works
D02 PRAGMA foreign_keys = OFF: allow list denied (23); no authorizer works
D03 ATTACH: allow list denied (23); no authorizer fails (too many attached databases - max 0)
D04 CREATE TEMP TABLE: allow list denied (23); no authorizer works

=== END TO END (each write case x each read case; stale = true overlap that the sets do not report) ===
pairs 468, true overlaps 137
raw authorizer sets: stale 17 [W12xR12 W12xR17 W13xR12 W13xR17 W14xR12 W14xR17 W15xR12 W15xR17 W17xR18 W18xR12 W18xR17 W19xR12 W19xR17 W20xR12 W20xR17 W21xR12 W21xR17], needless invalidations 82
with rules:          stale 0 [], needless invalidations 149
rules, no wildcard:  stale 0 [], needless invalidations 88

=== SUMMARY TABLE ===
reads: 20 cases, raw PASS 18 MISS 2 [R12 R17], ruled PASS 20 MISS 0 []
writes: 26 cases, raw PASS 23 MISS 3 [W12 W17 W25], ruled PASS 26 MISS 0 [], ruled without wildcard MISS 1 [W12]

=== COST 1: per-statement time, plain allow list vs recording authorizer ===
(prepare + execute on one open connection; authorizer runs at prepare, not per row)
read: single table by key  (21 rounds x 2000 statements, order rotated each round)
  none      median     3.06 us/stmt  p10     2.81  p90     3.70  min     2.76
  plain     median     3.63 us/stmt  p10     3.04  p90     4.48  min     3.03
  recording median     3.81 us/stmt  p10     3.26  p90     5.05  min     3.20
  recording minus plain: median 0.17 us/stmt (paired by round), p10 -0.67, p90 1.11; ratio of medians 1.048; callbacks per statement 4.0
read: join + subquery  (21 rounds x 2000 statements, order rotated each round)
  none      median    20.53 us/stmt  p10    20.12  p90    21.18  min    19.85
  plain     median    21.26 us/stmt  p10    20.67  p90    23.26  min    20.52
  recording median    21.48 us/stmt  p10    20.85  p90    22.89  min    20.73
  recording minus plain: median 0.24 us/stmt (paired by round), p10 -0.90, p90 0.85; ratio of medians 1.010; callbacks per statement 9.0
write: insert, synchronous=OFF  (21 rounds x 2000 statements, order rotated each round)
  none      median     5.62 us/stmt  p10     5.50  p90     5.86  min     5.42
  plain     median     5.76 us/stmt  p10     5.66  p90     6.16  min     5.62
  recording median     6.25 us/stmt  p10     5.87  p90     6.54  min     5.76
  recording minus plain: median 0.49 us/stmt (paired by round), p10 0.09, p90 0.74; ratio of medians 1.084; callbacks per statement 1.0
write: insert, synchronous=FULL (worker setting)  (15 rounds x 200 statements, order rotated each round)
  none      median    30.91 us/stmt  p10    28.89  p90    54.94  min    27.26
  plain     median    31.15 us/stmt  p10    30.12  p90    63.90  min    30.03
  recording median    32.38 us/stmt  p10    30.75  p90    59.06  min    30.59
  recording minus plain: median 0.42 us/stmt (paired by round), p10 -7.21, p90 1.64; ratio of medians 1.040; callbacks per statement 1.0
context: one whole read request as the worker does it (open, pragmas, authorizer, prepare, run, close): median 185.50 us, p10 171.38, p90 220.50 (300 runs)

=== COST 2: find affected subscriptions (Map from table to Set of subscription ids) ===
10000 subscriptions, 50 tables, read sets 1 to 4 tables (mean 2.50), uniform random; index build 1.64 ms
  write set of 1 table                 affected   491  median      4.13 us  p99      5.42 us  (20000 runs)
  write set of 3 tables                affected  1408  median     13.83 us  p99     39.04 us  (20000 runs)
  schema change (every subscription)   affected 10000  median    224.54 us  p99    272.96 us  (500 runs)
  re-register one subscription's read set after a re-render: median 0.29 us, p99 0.75 us (20000 runs)
```
