import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { App, AppId, AuditEvent, AuditKind, BundleId, OrgId, Workspace, WorkspaceId } from "@ag-os/protocol";
import { canonicalBundle, StoreInputError, sha256 } from "@ag-os/protocol";
import { migrate, transaction } from "./migrations.ts";

function nameFrom(value: unknown): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > 256 ||
    !value.isWellFormed() ||
    value.includes("\0")
  ) {
    throw new StoreInputError("Nombre no válido.");
  }
  return value;
}

export class Store {
  #db: DatabaseSync;

  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    try {
      this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL");
      migrate(this.#db);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close(): void {
    this.#db.close();
  }

  #insertOrg(): OrgId {
    const org = randomUUID() as OrgId;
    this.#db.prepare("INSERT INTO org (org_id) VALUES (?)").run(org);
    this.#appendAudit(org, "org.create", org);
    return org;
  }

  createOrg(): OrgId {
    return transaction(this.#db, () => this.#insertOrg());
  }

  localOrg(): OrgId {
    return transaction(this.#db, () => {
      const rows = this.#db.prepare("SELECT org_id FROM org LIMIT 2").all();
      if (rows.length > 1) throw new Error("El modo local requiere una sola organización.");
      return (rows[0]?.org_id as OrgId | undefined) ?? this.#insertOrg();
    });
  }

  createWorkspace(org: OrgId, rawName: unknown): Workspace {
    const workspace = { id: randomUUID() as WorkspaceId, name: nameFrom(rawName) };
    return transaction(this.#db, () => {
      this.#db
        .prepare("INSERT INTO workspace (org_id, id, name) VALUES (?, ?, ?)")
        .run(org, workspace.id, workspace.name);
      this.#appendAudit(org, "workspace.create", workspace.id);
      return workspace;
    });
  }

  listWorkspaces(org: OrgId): Workspace[] {
    return this.#db
      .prepare("SELECT id, name FROM workspace WHERE org_id = ? ORDER BY id")
      .all(org)
      .map((row) => ({ ...row }) as Workspace);
  }

  uploadBundle(org: OrgId, entry: unknown, files: unknown): { id: BundleId } {
    const bundle = canonicalBundle(entry, files);
    return transaction(this.#db, () => {
      const insert = this.#db
        .prepare("INSERT INTO bundle (org_id, id, manifest) VALUES (?, ?, ?) ON CONFLICT (org_id, id) DO NOTHING")
        .run(org, bundle.id, bundle.manifest);
      if (insert.changes > 0) {
        const insertBlob = this.#db.prepare(
          "INSERT INTO blob (org_id, hash, bytes) VALUES (?, ?, ?) ON CONFLICT (org_id, hash) DO NOTHING",
        );
        const insertFile = this.#db.prepare(
          "INSERT INTO bundle_file (org_id, bundle_id, path, blob_hash) VALUES (?, ?, ?, ?)",
        );
        for (const file of bundle.files) {
          insertBlob.run(org, file.hash, file.bytes);
          insertFile.run(org, bundle.id, file.path, file.hash);
        }
      }
      this.#appendAudit(org, "bundle.upload", bundle.id);
      return { id: bundle.id };
    });
  }

  createApp(org: OrgId, rawName: unknown, workspaceId: unknown, bundleId: unknown, runtime: unknown): App {
    const name = nameFrom(rawName);
    if (runtime !== "isolate" && runtime !== "container") throw new StoreInputError("Runtime no válido.");
    return transaction(this.#db, () => {
      if (
        typeof workspaceId !== "string" ||
        !this.#db.prepare("SELECT 1 FROM workspace WHERE org_id = ? AND id = ?").get(org, workspaceId)
      ) {
        throw new StoreInputError("Workspace no disponible.");
      }
      if (
        typeof bundleId !== "string" ||
        !this.#db.prepare("SELECT 1 FROM bundle WHERE org_id = ? AND id = ?").get(org, bundleId)
      ) {
        throw new StoreInputError("Bundle no disponible.");
      }
      const app: App = {
        id: randomUUID() as AppId,
        name,
        workspaceId: workspaceId as WorkspaceId,
        bundleId: bundleId as BundleId,
        runtime,
      };
      this.#db
        .prepare("INSERT INTO app (org_id, id, name, workspace_id, bundle_id, runtime) VALUES (?, ?, ?, ?, ?, ?)")
        .run(org, app.id, name, workspaceId, bundleId, runtime);
      this.#appendAudit(org, "app.create", app.id);
      return app;
    });
  }

  listApps(org: OrgId): App[] {
    return this.#db
      .prepare(
        "SELECT id, name, workspace_id AS workspaceId, bundle_id AS bundleId, runtime FROM app WHERE org_id = ? ORDER BY id",
      )
      .all(org)
      .map((row) => ({ ...row }) as App);
  }

  #appendAudit(orgId: OrgId, kind: AuditKind, subjectId: string): void {
    const last = this.#db
      .prepare("SELECT sequence, hash FROM audit_event WHERE org_id = ? ORDER BY sequence DESC LIMIT 1")
      .get(orgId) as Pick<AuditEvent, "sequence" | "hash"> | undefined;
    const sequence = (last?.sequence ?? 0) + 1;
    const at = new Date().toISOString();
    const previousHash = last?.hash ?? null;
    const hash = sha256(JSON.stringify({ orgId, sequence, at, kind, subjectId, previousHash }));
    this.#db
      .prepare(
        "INSERT INTO audit_event (org_id, sequence, at, kind, subject_id, previous_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(orgId, sequence, at, kind, subjectId, previousHash, hash);
  }

  listAudit(org: OrgId): AuditEvent[] {
    return this.#db
      .prepare(
        `SELECT org_id AS orgId, sequence, at, kind, subject_id AS subjectId, previous_hash AS previousHash, hash
        FROM audit_event WHERE org_id = ? ORDER BY sequence`,
      )
      .all(org)
      .map((row) => ({ ...row }) as AuditEvent);
  }
}
