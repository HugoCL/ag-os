import { randomUUID } from "node:crypto";
import { statfsSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  App,
  AppId,
  AuditEvent,
  AuditKind,
  BundleId,
  CallResult,
  Grant,
  GrantId,
  HostLimits,
  JsonValue,
  OrgId,
  ProcessBundle,
  ProcessId,
  ProcessInfo,
  ProcessRecord,
  Resource,
  ResourceId,
  Workspace,
  WorkspaceId,
} from "@ag-os/protocol";
import {
  canonicalBundle,
  DEFAULT_HOST_LIMITS,
  GuestError,
  parseJsonValue,
  StoreInputError,
  sha256,
} from "@ag-os/protocol";
import { migrate, transaction } from "./migrations.ts";
import { type ResourceMethod, resourceType } from "./resources.ts";
import { type SqlMode, SqlPool } from "./sqlite.ts";

const BINDING = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** The refusals that a guest can see. Each one is a code and a short message. */
const REFUSALS = {
  unknown_process: "Proceso desconocido.",
  process_stopped: "El proceso está detenido.",
  no_grant: "No hay una grant para ese binding.",
  grant_revoked: "La grant fue revocada.",
  unknown_method: "El tipo de recurso no tiene ese método.",
  method_not_granted: "La grant no permite ese método.",
  invalid_arguments: "Argumentos no válidos.",
  disk_full: "Espacio libre insuficiente en el volumen de datos.",
  internal: "Error interno del kernel.",
} as const;

const refuse = (code: keyof typeof REFUSALS): CallResult => ({ status: "error", code, message: REFUSALS[code] });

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

export type StoreOptions = {
  limits?: Partial<HostLimits>;
  freeDiskFraction?: () => number;
};

function diskFreeAt(path: string): () => number {
  if (path === ":memory:") return () => 1;
  const dir = dirname(path);
  return () => {
    const fs = statfsSync(dir);
    return fs.blocks > 0 ? fs.bavail / fs.blocks : 0;
  };
}

export class Store {
  #db: DatabaseSync;
  #limits: HostLimits;
  #freeDiskFraction: () => number;
  #sql = new SqlPool();
  #appState: string;

  constructor(path: string, options: StoreOptions = {}) {
    this.#limits = { ...DEFAULT_HOST_LIMITS, ...options.limits };
    this.#freeDiskFraction = options.freeDiskFraction ?? diskFreeAt(path);
    this.#appState = join(dirname(path), "app-state");
    this.#db = new DatabaseSync(path);
    try {
      this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL");
      migrate(this.#db);
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  async close(): Promise<void> {
    await this.#sql.close();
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

  uploadBundle(org: OrgId, entry: unknown, files: unknown, workspaceId?: unknown): { id: BundleId } {
    const bundle = canonicalBundle(entry, files);
    return transaction(this.#db, () => {
      if (
        workspaceId !== undefined &&
        (typeof workspaceId !== "string" ||
          !this.#db.prepare("SELECT 1 FROM workspace WHERE org_id = ? AND id = ?").get(org, workspaceId))
      ) {
        throw new StoreInputError("Workspace no disponible.");
      }
      if (this.#freeDiskFraction() < this.#limits.minFreeDiskFraction) {
        throw new StoreInputError("Espacio libre insuficiente en el volumen de datos.");
      }
      if (typeof workspaceId === "string") {
        const existingHashes = new Set(
          this.#db
            .prepare(
              `SELECT DISTINCT bf.blob_hash AS hash, length(bl.bytes) AS size
              FROM workspace_bundle wb
              JOIN bundle_file bf ON bf.org_id = wb.org_id AND bf.bundle_id = wb.bundle_id
              JOIN blob bl ON bl.org_id = bf.org_id AND bl.hash = bf.blob_hash
              WHERE wb.org_id = ? AND wb.workspace_id = ?`,
            )
            .all(org, workspaceId)
            .map((row) => [row.hash as string, Number(row.size)] as const),
        );
        let total = 0;
        const seen = new Set<string>();
        for (const [hash, size] of existingHashes) {
          seen.add(hash);
          total += size;
        }
        for (const file of bundle.files) {
          if (seen.has(file.hash)) continue;
          seen.add(file.hash);
          total += file.bytes.byteLength;
        }
        if (total > this.#limits.workspaceBundleBytes) {
          throw new StoreInputError("Límite de almacenamiento de bundles del workspace alcanzado.");
        }
      }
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
      if (typeof workspaceId === "string") {
        this.#db
          .prepare(
            "INSERT INTO workspace_bundle (org_id, workspace_id, bundle_id) VALUES (?, ?, ?) ON CONFLICT (org_id, workspace_id, bundle_id) DO NOTHING",
          )
          .run(org, workspaceId, bundle.id);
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

  createResource(org: OrgId, workspaceId: unknown, type: unknown): Resource {
    if (typeof type !== "string" || !resourceType(type)) throw new StoreInputError("Tipo de recurso no válido.");
    return transaction(this.#db, () => {
      if (
        typeof workspaceId !== "string" ||
        !this.#db.prepare("SELECT 1 FROM workspace WHERE org_id = ? AND id = ?").get(org, workspaceId)
      ) {
        throw new StoreInputError("Workspace no disponible.");
      }
      const resource: Resource = { id: randomUUID() as ResourceId, workspaceId: workspaceId as WorkspaceId, type };
      this.#db
        .prepare("INSERT INTO resource (org_id, id, workspace_id, type) VALUES (?, ?, ?, ?)")
        .run(org, resource.id, workspaceId, type);
      this.#appendAudit(org, "resource.create", resource.id, { type });
      return resource;
    });
  }

  createGrant(org: OrgId, appId: unknown, resourceId: unknown, binding: unknown, methods: unknown): Grant {
    if (typeof binding !== "string" || !BINDING.test(binding)) throw new StoreInputError("Binding no válido.");
    if (
      !Array.isArray(methods) ||
      methods.length === 0 ||
      !methods.every((method) => typeof method === "string") ||
      new Set(methods).size !== methods.length
    ) {
      throw new StoreInputError("Métodos no válidos.");
    }
    return transaction(this.#db, () => {
      const app =
        typeof appId === "string"
          ? this.#db.prepare("SELECT workspace_id FROM app WHERE org_id = ? AND id = ?").get(org, appId)
          : undefined;
      if (!app) throw new StoreInputError("App no disponible.");
      const resource =
        typeof resourceId === "string"
          ? this.#db.prepare("SELECT workspace_id, type FROM resource WHERE org_id = ? AND id = ?").get(org, resourceId)
          : undefined;
      if (!resource) throw new StoreInputError("Recurso no disponible.");
      if (resource.workspace_id !== app.workspace_id) {
        throw new StoreInputError("El recurso pertenece a otro workspace.");
      }
      const type = resourceType(resource.type as string);
      if (!type || !methods.every((method) => Object.hasOwn(type.methods, method))) {
        throw new StoreInputError("Métodos no válidos.");
      }
      const live = this.#db
        .prepare(
          "SELECT 1 FROM capability_grant WHERE org_id = ? AND app_id = ? AND binding = ? AND revoked_at IS NULL",
        )
        .get(org, appId as string, binding);
      if (live) throw new StoreInputError("La app ya tiene ese binding.");
      const grant: Grant = {
        id: randomUUID() as GrantId,
        appId: appId as AppId,
        resourceId: resourceId as ResourceId,
        binding,
        methods: [...methods],
      };
      this.#db
        .prepare(
          "INSERT INTO capability_grant (org_id, id, app_id, resource_id, binding, methods) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(org, grant.id, grant.appId, grant.resourceId, binding, JSON.stringify(grant.methods));
      this.#appendAudit(org, "grant.create", grant.id, { appId: grant.appId, resourceId: grant.resourceId, binding });
      return grant;
    });
  }

  revokeGrant(org: OrgId, grantId: unknown): Grant {
    return transaction(this.#db, () => {
      const row =
        typeof grantId === "string"
          ? this.#db
              .prepare(
                `SELECT id, app_id AS appId, resource_id AS resourceId, binding, methods FROM capability_grant
                WHERE org_id = ? AND id = ? AND revoked_at IS NULL`,
              )
              .get(org, grantId)
          : undefined;
      if (!row) throw new StoreInputError("Grant no disponible.");
      this.#db
        .prepare("UPDATE capability_grant SET revoked_at = ? WHERE org_id = ? AND id = ?")
        .run(new Date().toISOString(), org, grantId as string);
      this.#appendAudit(org, "grant.revoke", grantId as string);
      return { ...row, methods: JSON.parse(row.methods as string) } as Grant;
    });
  }

  /** Records a new process and returns what a driver needs to start it: the code and the binding names. */
  startProcess(
    org: OrgId,
    appId: unknown,
  ): { process: ProcessInfo; runtime: App["runtime"]; bundle: ProcessBundle; bindings: string[] } {
    return transaction(this.#db, () => {
      const app =
        typeof appId === "string"
          ? this.#db
              .prepare("SELECT workspace_id, bundle_id, runtime FROM app WHERE org_id = ? AND id = ?")
              .get(org, appId)
          : undefined;
      if (!app) throw new StoreInputError("App no disponible.");
      const workspaceRunning = Number(
        this.#db
          .prepare(
            `SELECT count(*) AS count FROM process p
            JOIN app a ON a.org_id = p.org_id AND a.id = p.app_id
            WHERE p.org_id = ? AND a.workspace_id = ? AND p.state = 'running'`,
          )
          .get(org, app.workspace_id as string)?.count ?? 0,
      );
      if (workspaceRunning >= this.#limits.workspaceProcesses) {
        throw new StoreInputError("Límite de procesos del workspace alcanzado.");
      }
      const hostRunning = Number(
        this.#db.prepare("SELECT count(*) AS count FROM process WHERE state = 'running'").get()?.count ?? 0,
      );
      if (hostRunning >= this.#limits.hostProcesses) {
        throw new StoreInputError("Límite de procesos del host alcanzado.");
      }
      const bundleId = app.bundle_id as BundleId;
      const manifest = this.#db.prepare("SELECT manifest FROM bundle WHERE org_id = ? AND id = ?").get(org, bundleId);
      const files = new Map(
        this.#db
          .prepare(
            `SELECT f.path, b.bytes FROM bundle_file f JOIN blob b ON b.org_id = f.org_id AND b.hash = f.blob_hash
            WHERE f.org_id = ? AND f.bundle_id = ?`,
          )
          .all(org, bundleId)
          .map((row) => [row.path as string, row.bytes as Uint8Array]),
      );
      const bindings = this.#db
        .prepare(
          "SELECT binding FROM capability_grant WHERE org_id = ? AND app_id = ? AND revoked_at IS NULL ORDER BY binding",
        )
        .all(org, appId as string)
        .map((row) => row.binding as string);
      const process: ProcessInfo = { id: randomUUID() as ProcessId, appId: appId as AppId };
      this.#db
        .prepare("INSERT INTO process (org_id, id, app_id, state) VALUES (?, ?, ?, 'running')")
        .run(org, process.id, process.appId);
      this.#appendAudit(org, "process.start", process.id, { appId: process.appId, bindings });
      const { entry } = JSON.parse(manifest?.manifest as string) as { entry: string };
      return { process, runtime: app.runtime as App["runtime"], bundle: { id: bundleId, entry, files }, bindings };
    });
  }

  endProcess(org: OrgId, processId: ProcessId, reason: string): void {
    transaction(this.#db, () => {
      const ended = this.#db
        .prepare(
          "UPDATE process SET state = 'stopped', exit_reason = ? WHERE org_id = ? AND id = ? AND state = 'running'",
        )
        .run(reason, org, processId);
      if (ended.changes > 0) this.#appendAudit(org, "process.stop", processId, { reason });
    });
  }

  reconcileRunningProcesses(reason = "kernel_restarted"): number {
    return transaction(this.#db, () => {
      const stale = this.#db.prepare("SELECT org_id, id FROM process WHERE state = 'running'").all() as {
        org_id: OrgId;
        id: ProcessId;
      }[];
      if (stale.length === 0) return 0;
      this.#db.prepare("UPDATE process SET state = 'stopped', exit_reason = ? WHERE state = 'running'").run(reason);
      for (const row of stale) {
        this.#appendAudit(row.org_id, "process.stop", row.id, { reason });
      }
      return stale.length;
    });
  }

  getProcess(org: OrgId, processId: ProcessId): ProcessRecord | undefined {
    const row = this.#db
      .prepare("SELECT id, app_id AS appId, state, exit_reason AS exitReason FROM process WHERE org_id = ? AND id = ?")
      .get(org, processId);
    return row ? ({ ...row } as ProcessRecord) : undefined;
  }

  /**
   * The only path from a guest to a resource. Control-plane effects commit with their audit event;
   * SQL effects write a start record before running and a result record when they finish.
   */
  async dispatch(
    org: OrgId,
    processId: ProcessId,
    binding: string,
    method: string,
    args: unknown,
  ): Promise<CallResult> {
    try {
      const call = this.#resolveCall(org, processId, binding, method, args);
      if (!("implementation" in call)) {
        return transaction(this.#db, () => this.#recordCall(org, processId, binding, method, call));
      }
      const { implementation, appId, resourceId, args: parsed } = call;
      if ("sql" in implementation)
        return await this.#dispatchSql(org, processId, binding, implementation.sql, appId, parsed);
      return transaction(this.#db, () =>
        this.#recordCall(org, processId, binding, method, this.#runControl(implementation, org, resourceId, parsed)),
      );
    } catch {
      return refuse("internal");
    }
  }

  recordCapabilityRefusal(org: OrgId, processId: ProcessId, binding: string, method: string, code: string): void {
    if (this.#freeDiskFraction() < this.#limits.minFreeDiskFraction) return;
    transaction(this.#db, () => {
      this.#appendAudit(org, "capability.call", processId, { binding, method, status: "error", code });
    });
  }

  #recordCall(org: OrgId, process: ProcessId, binding: string, method: string, result: CallResult, callId?: string) {
    const detail: Record<string, JsonValue> = { binding, method, status: result.status };
    if (callId) detail.callId = callId;
    if (result.status === "error") {
      detail.code = result.code;
      if (callId && (result.code === "sql_timeout" || result.code === "sql_worker")) detail.status = "unknown";
    }
    this.#appendAudit(org, "capability.call", process, detail);
    return result;
  }

  async #dispatchSql(org: OrgId, process: ProcessId, binding: string, mode: SqlMode, app: AppId, args: JsonValue[]) {
    const callId = mode === "exec" ? randomUUID() : undefined;
    if (callId) {
      this.#db.exec("PRAGMA synchronous = FULL");
      try {
        transaction(this.#db, () =>
          this.#appendAudit(org, "capability.effect.start", process, { binding, method: mode, callId }),
        );
      } finally {
        this.#db.exec("PRAGMA synchronous = NORMAL");
      }
    }
    const result = await this.#sql.run({ path: join(this.#appState, `${org}-${app}.sqlite`), mode, args });
    return transaction(this.#db, () => this.#recordCall(org, process, binding, mode, result, callId));
  }

  #resolveCall(
    org: OrgId,
    processId: ProcessId,
    binding: string,
    method: string,
    rawArgs: unknown,
  ): CallResult | { implementation: ResourceMethod; appId: AppId; resourceId: string; args: JsonValue[] } {
    const process = this.#db
      .prepare("SELECT app_id, state FROM process WHERE org_id = ? AND id = ?")
      .get(org, processId);
    if (!process) return refuse("unknown_process");
    if (process.state !== "running") return refuse("process_stopped");
    const grant = this.#db
      .prepare(
        `SELECT g.methods, r.id AS resource_id, r.type FROM capability_grant g
        JOIN resource r ON r.org_id = g.org_id AND r.id = g.resource_id
        WHERE g.org_id = ? AND g.app_id = ? AND g.binding = ? AND g.revoked_at IS NULL`,
      )
      .get(org, process.app_id as string, binding);
    if (!grant) {
      const revoked = this.#db
        .prepare("SELECT 1 FROM capability_grant WHERE org_id = ? AND app_id = ? AND binding = ?")
        .get(org, process.app_id as string, binding);
      return refuse(revoked ? "grant_revoked" : "no_grant");
    }
    const type = resourceType(grant.type as string);
    const resourceMethod = type && Object.hasOwn(type.methods, method) ? type.methods[method] : undefined;
    if (!resourceMethod) return refuse("unknown_method");
    if (!(JSON.parse(grant.methods as string) as string[]).includes(method)) return refuse("method_not_granted");
    const args = parseJsonValue(rawArgs);
    if (!args.ok || !Array.isArray(args.value) || !resourceMethod.args(args.value)) return refuse("invalid_arguments");
    if (resourceMethod.addsData && this.#freeDiskFraction() < this.#limits.minFreeDiskFraction) {
      return refuse("disk_full");
    }
    return {
      implementation: resourceMethod,
      appId: process.app_id as AppId,
      resourceId: grant.resource_id as string,
      args: args.value,
    };
  }

  #runControl(
    method: Extract<ResourceMethod, { run: unknown }>,
    org: OrgId,
    id: string,
    args: JsonValue[],
  ): CallResult {
    this.#db.exec("SAVEPOINT effect");
    try {
      const value = method.run(this.#db, { org, id }, args);
      if (!method.result(value)) throw new Error("invalid result");
      this.#db.exec("RELEASE effect");
      return { status: "done", value };
    } catch (error) {
      this.#db.exec("ROLLBACK TO effect");
      this.#db.exec("RELEASE effect");
      if (error instanceof GuestError) return { status: "error", code: error.code, message: error.message };
      return refuse("internal");
    }
  }

  #appendAudit(orgId: OrgId, kind: AuditKind, subjectId: string, detail: JsonValue | null = null): void {
    const last = this.#db
      .prepare("SELECT sequence, hash FROM audit_event WHERE org_id = ? ORDER BY sequence DESC LIMIT 1")
      .get(orgId) as Pick<AuditEvent, "sequence" | "hash"> | undefined;
    const sequence = (last?.sequence ?? 0) + 1;
    const at = new Date().toISOString();
    const previousHash = last?.hash ?? null;
    // An event without detail hashes as it did before the detail column existed.
    const hashed =
      detail === null
        ? { orgId, sequence, at, kind, subjectId, previousHash }
        : { orgId, sequence, at, kind, subjectId, detail, previousHash };
    const hash = sha256(JSON.stringify(hashed));
    this.#db
      .prepare(
        `INSERT INTO audit_event (org_id, sequence, at, kind, subject_id, detail, previous_hash, hash)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(orgId, sequence, at, kind, subjectId, detail === null ? null : JSON.stringify(detail), previousHash, hash);
  }

  listAudit(org: OrgId): AuditEvent[] {
    return this.#db
      .prepare(
        `SELECT org_id AS orgId, sequence, at, kind, subject_id AS subjectId, detail, previous_hash AS previousHash, hash
        FROM audit_event WHERE org_id = ? ORDER BY sequence`,
      )
      .all(org)
      .map((row) => {
        const event: Record<string, unknown> = { ...row };
        if (row.detail === null) delete event.detail;
        else event.detail = JSON.parse(row.detail as string);
        return event as AuditEvent;
      });
  }
}
