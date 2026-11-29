import { randomUUID } from "node:crypto";
import { statfsSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  App,
  AppId,
  AuditCheckpoint,
  AuditEvent,
  AuditKind,
  BundleId,
  CallResult,
  Grant,
  GrantId,
  HostLimits,
  JsonValue,
  Observation,
  OrgId,
  ProcessBundle,
  ProcessId,
  ProcessInfo,
  ProcessLimits,
  ProcessRecord,
  Resource,
  ResourceId,
  Workspace,
  WorkspaceId,
} from "@ag-os/protocol";
import { canonicalBundle, DEFAULT_HOST_LIMITS, GuestError, parseJsonValue, StoreInputError } from "@ag-os/protocol";
import { Audit } from "./audit.ts";
import { IdentityStore, type Scope, scopeOf } from "./identity-store.ts";
import { migrate, transaction } from "./migrations.ts";
import { Policy, policyBounds } from "./policy.ts";
import { type ResourceMethod, resourceType } from "./resources.ts";
import { type SqlMode, SqlPool } from "./sqlite.ts";

const BINDING = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
type ReadRefs = Pick<Observation, "processId" | "grantId" | "resourceId">;

/** The refusals that a guest can see. Each one is a code and a short message. */
const REFUSALS = {
  unknown_process: "Proceso desconocido.",
  process_stopped: "El proceso está detenido.",
  no_grant: "No hay una grant para ese binding.",
  grant_revoked: "La grant fue revocada.",
  resource_disabled: "El tipo de recurso está desactivado.",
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
  bounds?: ReturnType<typeof policyBounds>;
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
  #policy: Policy;
  #audit: Audit;
  readonly identity: IdentityStore;

  constructor(path: string, options: StoreOptions = {}) {
    this.#limits = { ...DEFAULT_HOST_LIMITS, ...options.limits };
    this.#freeDiskFraction = options.freeDiskFraction ?? diskFreeAt(path);
    this.#appState = join(dirname(path), "app-state");
    this.#db = new DatabaseSync(path);
    const bounds = options.bounds ?? policyBounds({});
    this.#policy = new Policy(this.#db, {
      ...bounds,
      maximum: {
        ...bounds.maximum,
        workspaceBundleBytes: Math.min(bounds.maximum.workspaceBundleBytes, this.#limits.workspaceBundleBytes),
        workspaceProcesses: Math.min(bounds.maximum.workspaceProcesses, this.#limits.workspaceProcesses),
      },
    });
    this.#audit = new Audit(this.#db);
    this.identity = new IdentityStore(this.#db, (...args) => this.#appendAudit(...args));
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

  setResourceType(scope: Scope, type: unknown, enabled: unknown) {
    const { org, actor } = scopeOf(scope);
    if (typeof type !== "string" || !resourceType(type) || typeof enabled !== "boolean") {
      throw new StoreInputError("Tipo de recurso o estado no válido.");
    }
    return transaction(this.#db, () => {
      const detail = { type, enabled };
      this.#policy.setResource(org, type, enabled);
      this.#appendAudit(org, "admin.resource_type", org, detail, actor ?? undefined);
      return detail;
    });
  }

  setLimit(scope: Scope, name: unknown, value: unknown) {
    const { org, actor } = scopeOf(scope);
    return transaction(this.#db, () => {
      const detail = this.#policy.setLimit(org, name, value);
      this.#appendAudit(org, "admin.limit", org, detail, actor ?? undefined);
      return detail;
    });
  }

  setRetention(scope: Scope, days: unknown) {
    const { org, actor } = scopeOf(scope);
    return transaction(this.#db, () => {
      const detail = this.#policy.setRetention(org, days);
      this.#appendAudit(org, "admin.retention", org, detail, actor ?? undefined);
      return detail;
    });
  }

  createWorkspace(scope: Scope, rawName: unknown): Workspace {
    const { org, actor } = scopeOf(scope);
    const workspace = { id: randomUUID() as WorkspaceId, name: nameFrom(rawName) };
    return transaction(this.#db, () => {
      this.#db
        .prepare("INSERT INTO workspace (org_id, id, name, owner_id) VALUES (?, ?, ?, ?)")
        .run(org, workspace.id, workspace.name, actor);
      this.#appendAudit(org, "workspace.create", workspace.id, null, actor ?? undefined);
      return workspace;
    });
  }

  listWorkspaces(scope: Scope): Workspace[] {
    const { org, actor } = scopeOf(scope);
    return this.#db
      .prepare("SELECT id, name FROM workspace WHERE org_id = ? AND owner_id IS ? ORDER BY id")
      .all(org, actor)
      .map((row) => ({ ...row }) as Workspace);
  }

  #checkWorkspaceBundle(org: OrgId, workspaceId: WorkspaceId, files: Iterable<readonly [string, number]>) {
    const stored = this.#db
      .prepare(`SELECT DISTINCT bf.blob_hash AS hash, length(bl.bytes) AS size
        FROM workspace_bundle wb
        JOIN bundle_file bf ON bf.org_id = wb.org_id AND bf.bundle_id = wb.bundle_id
        JOIN blob bl ON bl.org_id = bf.org_id AND bl.hash = bf.blob_hash
        WHERE wb.org_id = ? AND wb.workspace_id = ?`)
      .all(org, workspaceId);
    let added = 0;
    const seen = new Set(stored.map((file) => file.hash));
    for (const [hash, size] of files) {
      if (seen.has(hash)) continue;
      seen.add(hash);
      added += size;
    }
    const total = stored.reduce((sum, file) => sum + Number(file.size), added);
    if (added > 0 && total > this.#policy.limit(org, "workspaceBundleBytes")) {
      throw new StoreInputError("Límite de bytes de bundles del workspace alcanzado.");
    }
  }

  #linkWorkspaceBundle(org: OrgId, workspaceId: WorkspaceId, bundleId: BundleId) {
    this.#db
      .prepare("INSERT INTO workspace_bundle (org_id, workspace_id, bundle_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING")
      .run(org, workspaceId, bundleId);
  }

  uploadBundle(scope: Scope, entry: unknown, files: unknown, rawWorkspaceId?: unknown): { id: BundleId } {
    const { org, actor } = scopeOf(scope);
    const bundle = canonicalBundle(entry, files);
    return transaction(this.#db, () => {
      const workspaceId = rawWorkspaceId === undefined ? undefined : this.#ownedWorkspace(scope, rawWorkspaceId);
      if (this.#freeDiskFraction() < this.#limits.minFreeDiskFraction) {
        throw new StoreInputError("Espacio libre insuficiente en el volumen de datos.");
      }
      if (workspaceId)
        this.#checkWorkspaceBundle(
          org,
          workspaceId,
          bundle.files.map((file) => [file.hash, file.bytes.byteLength]),
        );
      const insert = this.#db
        .prepare(
          "INSERT INTO bundle (org_id, id, manifest, local_owner) VALUES (?, ?, ?, ?) ON CONFLICT (org_id, id) DO NOTHING",
        )
        .run(org, bundle.id, bundle.manifest, actor === null ? 1 : 0);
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
      if (workspaceId) this.#linkWorkspaceBundle(org, workspaceId, bundle.id);
      if (actor !== null) {
        this.#db
          .prepare("INSERT INTO bundle_owner (org_id, bundle_id, user_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING")
          .run(org, bundle.id, actor);
      } else if (insert.changes === 0) {
        this.#db.prepare("UPDATE bundle SET local_owner = 1 WHERE org_id = ? AND id = ?").run(org, bundle.id);
      }
      this.#appendAudit(org, "bundle.upload", bundle.id, null, actor ?? undefined);
      return { id: bundle.id };
    });
  }

  #ownedWorkspace(scope: Scope, id: unknown): WorkspaceId {
    const { org, actor } = scopeOf(scope);
    if (
      typeof id !== "string" ||
      !this.#db.prepare("SELECT 1 FROM workspace WHERE org_id = ? AND id = ? AND owner_id IS ?").get(org, id, actor)
    ) {
      throw new StoreInputError("Workspace no disponible.");
    }
    return id as WorkspaceId;
  }

  createApp(scope: Scope, rawName: unknown, rawWorkspaceId: unknown, bundleId: unknown, runtime: unknown): App {
    const { org, actor } = scopeOf(scope);
    const name = nameFrom(rawName);
    if (runtime !== "isolate" && runtime !== "container") throw new StoreInputError("Runtime no válido.");
    return transaction(this.#db, () => {
      const workspaceId = this.#ownedWorkspace(scope, rawWorkspaceId);
      const owned =
        typeof bundleId === "string" &&
        (actor === null
          ? this.#db.prepare("SELECT 1 FROM bundle WHERE org_id = ? AND id = ? AND local_owner = 1").get(org, bundleId)
          : this.#db
              .prepare("SELECT 1 FROM bundle_owner WHERE org_id = ? AND bundle_id = ? AND user_id = ?")
              .get(org, bundleId, actor));
      if (!owned) throw new StoreInputError("Bundle no disponible.");
      const files = this.#db
        .prepare(`SELECT f.blob_hash AS hash, length(b.bytes) AS size
          FROM bundle_file f JOIN blob b ON b.org_id = f.org_id AND b.hash = f.blob_hash
          WHERE f.org_id = ? AND f.bundle_id = ?`)
        .all(org, bundleId as string)
        .map((file) => [file.hash as string, Number(file.size)] as const);
      this.#checkWorkspaceBundle(org, workspaceId, files);
      this.#linkWorkspaceBundle(org, workspaceId, bundleId as BundleId);
      const app: App = {
        id: randomUUID() as AppId,
        name,
        workspaceId,
        bundleId: bundleId as BundleId,
        runtime,
      };
      this.#db
        .prepare("INSERT INTO app (org_id, id, name, workspace_id, bundle_id, runtime) VALUES (?, ?, ?, ?, ?, ?)")
        .run(org, app.id, name, workspaceId, bundleId, runtime);
      this.#appendAudit(org, "app.create", app.id, null, actor ?? undefined);
      return app;
    });
  }

  listApps(scope: Scope): App[] {
    const { org, actor } = scopeOf(scope);
    return this.#db
      .prepare(
        `SELECT a.id, a.name, a.workspace_id AS workspaceId, a.bundle_id AS bundleId, a.runtime
        FROM app a JOIN workspace w ON w.org_id = a.org_id AND w.id = a.workspace_id
        WHERE a.org_id = ? AND w.owner_id IS ? ORDER BY a.id`,
      )
      .all(org, actor)
      .map((row) => ({ ...row }) as App);
  }

  createResource(scope: Scope, rawWorkspaceId: unknown, type: unknown): Resource {
    const { org, actor } = scopeOf(scope);
    if (typeof type !== "string" || !resourceType(type)) throw new StoreInputError("Tipo de recurso no válido.");
    return transaction(this.#db, () => {
      const workspaceId = this.#ownedWorkspace(scope, rawWorkspaceId);
      const resource: Resource = { id: randomUUID() as ResourceId, workspaceId, type };
      this.#db
        .prepare("INSERT INTO resource (org_id, id, workspace_id, type) VALUES (?, ?, ?, ?)")
        .run(org, resource.id, workspaceId, type);
      this.#appendAudit(org, "resource.create", resource.id, { type }, actor ?? undefined);
      return resource;
    });
  }

  createGrant(scope: Scope, appId: unknown, resourceId: unknown, binding: unknown, methods: unknown): Grant {
    const { org, actor } = scopeOf(scope);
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
          ? this.#db
              .prepare(`SELECT a.workspace_id FROM app a JOIN workspace w ON w.org_id = a.org_id AND w.id = a.workspace_id
            WHERE a.org_id = ? AND a.id = ? AND w.owner_id IS ?`)
              .get(org, appId, actor)
          : undefined;
      if (!app) throw new StoreInputError("App no disponible.");
      const resource =
        typeof resourceId === "string"
          ? this.#db
              .prepare(`SELECT r.workspace_id, r.type FROM resource r JOIN workspace w ON w.org_id = r.org_id AND w.id = r.workspace_id
            WHERE r.org_id = ? AND r.id = ? AND w.owner_id IS ?`)
              .get(org, resourceId, actor)
          : undefined;
      if (!resource) throw new StoreInputError("Recurso no disponible.");
      if (resource.workspace_id !== app.workspace_id) {
        throw new StoreInputError("El recurso pertenece a otro workspace.");
      }
      if (!this.#policy.enabled(org, resource.type as string)) throw new StoreInputError(REFUSALS.resource_disabled);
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
      this.#appendAudit(
        org,
        "grant.create",
        grant.id,
        { appId: grant.appId, resourceId: grant.resourceId, binding },
        actor ?? undefined,
      );
      return grant;
    });
  }

  revokeGrant(scope: Scope, grantId: unknown): Grant {
    const { org, actor } = scopeOf(scope);
    return transaction(this.#db, () => {
      const row =
        typeof grantId === "string"
          ? this.#db
              .prepare(
                `SELECT g.id, g.app_id AS appId, g.resource_id AS resourceId, g.binding, g.methods FROM capability_grant g
                JOIN app a ON a.org_id = g.org_id AND a.id = g.app_id
                JOIN workspace w ON w.org_id = a.org_id AND w.id = a.workspace_id
                WHERE g.org_id = ? AND g.id = ? AND w.owner_id IS ? AND g.revoked_at IS NULL`,
              )
              .get(org, grantId, actor)
          : undefined;
      if (!row) throw new StoreInputError("Grant no disponible.");
      this.#db
        .prepare("UPDATE capability_grant SET revoked_at = ? WHERE org_id = ? AND id = ?")
        .run(new Date().toISOString(), org, grantId as string);
      this.#appendAudit(org, "grant.revoke", grantId as string, null, actor ?? undefined);
      return { ...row, methods: JSON.parse(row.methods as string) } as Grant;
    });
  }

  /** Records a new process and returns what a driver needs to start it: the code and the binding names. */
  startProcess(
    scope: Scope,
    appId: unknown,
  ): {
    process: ProcessInfo;
    workspaceId: WorkspaceId;
    runtime: App["runtime"];
    bundle: ProcessBundle;
    bindings: string[];
    limits: ProcessLimits;
  } {
    const { org, actor } = scopeOf(scope);
    return transaction(this.#db, () => {
      const app =
        typeof appId === "string"
          ? this.#db
              .prepare(`SELECT a.workspace_id, a.bundle_id, a.runtime FROM app a JOIN workspace w ON w.org_id = a.org_id AND w.id = a.workspace_id
            WHERE a.org_id = ? AND a.id = ? AND w.owner_id IS ?`)
              .get(org, appId, actor)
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
      if (workspaceRunning >= this.#policy.limit(org, "workspaceProcesses")) {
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
      this.#appendAudit(org, "process.start", process.id, { appId: process.appId, bindings }, actor ?? undefined);
      const { entry } = JSON.parse(manifest?.manifest as string) as { entry: string };
      return {
        process,
        workspaceId: app.workspace_id as WorkspaceId,
        runtime: app.runtime as App["runtime"],
        bundle: { id: bundleId, entry, files },
        bindings,
        limits: this.#policy.processLimits(org),
      };
    });
  }

  endProcess(scope: Scope, processId: ProcessId, reason: string): void {
    const { org, actor } = scopeOf(scope);
    transaction(this.#db, () => {
      const ended = this.#db
        .prepare(
          "UPDATE process SET state = 'stopped', exit_reason = ? WHERE org_id = ? AND id = ? AND state = 'running'",
        )
        .run(reason, org, processId);
      if (ended.changes > 0) this.#appendAudit(org, "process.stop", processId, { reason }, actor ?? undefined);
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
      const { implementation, appId, resourceId, grantId, args: parsed } = call;
      const refs = { processId, grantId, resourceId };
      if ("sql" in implementation)
        return await this.#dispatchSql(org, refs, binding, implementation.sql, appId, parsed);
      return transaction(this.#db, () =>
        this.#recordCall(
          org,
          processId,
          binding,
          method,
          this.#runControl(implementation, org, resourceId, parsed),
          implementation.read ? refs : undefined,
        ),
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

  #recordCall(
    org: OrgId,
    process: ProcessId,
    binding: string,
    method: string,
    result: CallResult,
    read?: ReadRefs,
    callId?: string,
  ) {
    const detail: Record<string, JsonValue> = { binding, method, status: result.status };
    if (callId) detail.callId = callId;
    if (result.status === "error") {
      detail.code = result.code;
      if (callId && (result.code === "sql_timeout" || result.code === "sql_worker")) detail.status = "unknown";
    }
    const sequence = this.#appendAudit(org, "capability.call", process, detail);
    if (read && result.status === "done") {
      this.#db
        .prepare("INSERT INTO observation (org_id, sequence, process_id, grant_id, resource_id) VALUES (?, ?, ?, ?, ?)")
        .run(org, sequence, read.processId, read.grantId, read.resourceId);
    }
    return result;
  }

  async #dispatchSql(org: OrgId, refs: ReadRefs, binding: string, mode: SqlMode, app: AppId, args: JsonValue[]) {
    const callId = mode === "exec" ? randomUUID() : undefined;
    if (callId) {
      this.#db.exec("PRAGMA synchronous = FULL");
      try {
        transaction(this.#db, () =>
          this.#appendAudit(org, "capability.effect.start", refs.processId, { binding, method: mode, callId }),
        );
      } finally {
        this.#db.exec("PRAGMA synchronous = NORMAL");
      }
    }
    const result = await this.#sql.run({ path: join(this.#appState, `${org}-${app}.sqlite`), mode, args });
    return transaction(this.#db, () =>
      this.#recordCall(org, refs.processId, binding, mode, result, mode === "query" ? refs : undefined, callId),
    );
  }

  #resolveCall(
    org: OrgId,
    processId: ProcessId,
    binding: string,
    method: string,
    rawArgs: unknown,
  ):
    | CallResult
    | { implementation: ResourceMethod; appId: AppId; resourceId: ResourceId; grantId: GrantId; args: JsonValue[] } {
    const process = this.#db
      .prepare("SELECT app_id, state FROM process WHERE org_id = ? AND id = ?")
      .get(org, processId);
    if (!process) return refuse("unknown_process");
    if (process.state !== "running") return refuse("process_stopped");
    const grant = this.#db
      .prepare(
        `SELECT g.id AS grant_id, g.methods, r.id AS resource_id, r.type FROM capability_grant g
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
    if (!this.#policy.enabled(org, grant.type as string)) return refuse("resource_disabled");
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
      resourceId: grant.resource_id as ResourceId,
      grantId: grant.grant_id as GrantId,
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

  #appendAudit(
    orgId: OrgId,
    kind: AuditKind,
    subjectId: string,
    detail: JsonValue | null = null,
    actorId: AuditEvent["actorId"] = undefined,
  ) {
    return this.#audit.append(orgId, kind, subjectId, detail, actorId);
  }

  listAudit(org: OrgId, filter?: unknown): AuditEvent[] {
    return this.#audit.list(org, filter);
  }

  auditCheckpoint(org: OrgId): AuditCheckpoint | null {
    return this.#audit.checkpoint(org);
  }

  verifyAudit(org: OrgId, checkpoint?: unknown) {
    return this.#audit.verify(org, checkpoint);
  }

  pruneAudit(scope: Scope, now = Date.now()) {
    const { org, actor } = scopeOf(scope);
    return transaction(this.#db, () => {
      const cutoff = new Date(now - this.#policy.retention(org) * 86_400_000).toISOString();
      const result = this.#audit.prune(org, cutoff, actor ?? undefined);
      this.#db
        .prepare(`DELETE FROM observation WHERE org_id = ?
          AND sequence <= (SELECT sequence FROM audit_anchor WHERE org_id = ?)`)
        .run(org, org);
      return result;
    });
  }

  listObservations(org: OrgId, page: unknown = {}): Observation[] {
    if (page === null || typeof page !== "object" || Array.isArray(page)) {
      throw new StoreInputError("Página de observaciones no válida.");
    }
    const { after = 0, limit = 100 } = page as Record<string, unknown>;
    if (
      typeof after !== "number" ||
      !Number.isSafeInteger(after) ||
      after < 0 ||
      typeof limit !== "number" ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 1000
    ) {
      throw new StoreInputError("Página de observaciones no válida.");
    }
    return this.#db
      .prepare(`SELECT sequence, process_id AS processId, grant_id AS grantId, resource_id AS resourceId
      FROM observation WHERE org_id = ? AND sequence > ? ORDER BY sequence LIMIT ?`)
      .all(org, after, limit)
      .map((row) => ({ ...row }) as Observation);
  }
}
