import type { DatabaseSync } from "node:sqlite";

const migrations = [
  `
    CREATE TABLE org (
      org_id TEXT PRIMARY KEY NOT NULL
    ) STRICT;
    CREATE TABLE workspace (
      org_id TEXT NOT NULL REFERENCES org(org_id),
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      PRIMARY KEY (org_id, id)
    ) STRICT;
    CREATE TABLE bundle (
      org_id TEXT NOT NULL REFERENCES org(org_id),
      id TEXT NOT NULL,
      manifest TEXT NOT NULL,
      PRIMARY KEY (org_id, id)
    ) STRICT;
    CREATE TABLE blob (
      org_id TEXT NOT NULL REFERENCES org(org_id),
      hash TEXT NOT NULL,
      bytes BLOB NOT NULL,
      PRIMARY KEY (org_id, hash)
    ) STRICT;
    CREATE TABLE bundle_file (
      org_id TEXT NOT NULL,
      bundle_id TEXT NOT NULL,
      path TEXT NOT NULL,
      blob_hash TEXT NOT NULL,
      PRIMARY KEY (org_id, bundle_id, path),
      FOREIGN KEY (org_id, bundle_id) REFERENCES bundle(org_id, id),
      FOREIGN KEY (org_id, blob_hash) REFERENCES blob(org_id, hash)
    ) STRICT;
    CREATE TABLE app (
      org_id TEXT NOT NULL,
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      bundle_id TEXT NOT NULL,
      runtime TEXT NOT NULL CHECK (runtime IN ('isolate', 'container')),
      PRIMARY KEY (org_id, id),
      FOREIGN KEY (org_id, workspace_id) REFERENCES workspace(org_id, id),
      FOREIGN KEY (org_id, bundle_id) REFERENCES bundle(org_id, id)
    ) STRICT;
    CREATE TABLE audit_event (
      org_id TEXT NOT NULL REFERENCES org(org_id),
      sequence INTEGER NOT NULL,
      at TEXT NOT NULL,
      kind TEXT NOT NULL,
      subject_id TEXT NOT NULL,
      previous_hash TEXT,
      hash TEXT NOT NULL,
      PRIMARY KEY (org_id, sequence)
    ) STRICT;
  `,
];

export function transaction<T>(db: DatabaseSync, write: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = write();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export function migrate(db: DatabaseSync): void {
  transaction(db, () => {
    const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
    if (version > migrations.length) throw new Error("La base de datos requiere una versión más reciente del kernel.");
    for (const [index, migration] of migrations.entries()) {
      if (index < version) continue;
      db.exec(migration);
      db.exec(`PRAGMA user_version = ${index + 1}`);
    }
  });
}
