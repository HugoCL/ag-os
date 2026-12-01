import { randomUUID } from "node:crypto";
import { statfsSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { type AgentProfile, agentProfiles, defaultAgentProfileId } from "@ag-os/agent";
import type {
  Action,
  ActionId,
  ActionState,
  App,
  AppId,
  Approval,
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
  UserId,
  Workspace,
  WorkspaceId,
} from "@ag-os/protocol";
import { canonicalBundle, DEFAULT_HOST_LIMITS, GuestError, parseJsonValue, StoreInputError } from "@ag-os/protocol";
import { transition } from "./actions.ts";
import { AppAccess } from "./app-access.ts";
import { AppDrafts, compileChecklist, type ProvisionChecklist } from "./app-drafts.ts";
import { Audit } from "./audit.ts";
import { Blueprints } from "./blueprints.ts";
import { type ChangeEntry, ChangeHashes, type ChangeSet, ChangeSetBuilder } from "./change-sets.ts";
import { ChatShares } from "./chat-shares.ts";
import { type PolicySnapshot, policySnapshot, type sourcePolicy } from "./chat-sources.ts";
import { ChatStore } from "./chat-store.ts";
import { Compositions, compileComposition, compositionEntry } from "./compositions.ts";
import {
  applyGrowth,
  type Recipient,
  type RequirementGraph,
  recipientOf,
  recordRequirements,
  requirementGraph,
  requirementRef,
  SOURCES_DENIED,
  verifyRequirements,
} from "./data-requirements.ts";
import { Flows, markFlowEffect } from "./flows.ts";
import { IdentityStore, type Scope, scopeOf } from "./identity-store.ts";
import { AppGates, type GateWait } from "./limits.ts";
import { type ChangeSequences, LiveHub, type LiveHubOptions } from "./live-hub.ts";
import { migrate, transaction } from "./migrations.ts";
import { Policy, policyBounds } from "./policy.ts";
import { RecipientGrants } from "./recipient-grants.ts";
import { kv, type ResourceMethod, resourceType } from "./resources.ts";
import { fenceSqlWrites, type SqlMode, type SqlOutcome, SqlPool } from "./sqlite.ts";

/** The levels of ADR 0018. The App Gateway and the Shell use `user` and `reader` once a teammate can open an App. */
export type PersonLevel = "owner" | "user" | "reader";

/**
 * A write the kernel recorded as unknown. That is `sql_timeout` or `sql_worker`, or the lost record of one.
 * The guest's own return value is not a record of the call.
 */
export function isUnknownOutcome(record: { status?: unknown; code?: unknown }): boolean {
  return (
    record.status === "unknown" &&
    (record.code === undefined ||
      record.code === "sql_timeout" ||
      record.code === "sql_worker" ||
      record.code === "internal")
  );
}

/** Who caused an invocation. The kernel binds one to each invocation, and the App cannot read it. */
export type InvocationActor =
  | { kind: "person"; userId: UserId | "local-owner"; level: PersonLevel }
  | { kind: "flow"; flowId: string; version: number; runId: string; stepId: string }
  | { kind: "lifecycle" };

/** In local owner mode there is no user row. */
export const LOCAL_OWNER: InvocationActor = Object.freeze({
  kind: "person",
  userId: "local-owner",
  level: "owner",
});

/** The actor of an invocation that a person starts today. Only the owner of a workspace starts a process. */
export function actorOf(scope: Scope): InvocationActor {
  return typeof scope === "string" ? LOCAL_OWNER : { kind: "person", userId: scope.id, level: "owner" };
}

/** What the decision of a route says about a person now. A denial carries the code and text that the route answers with. */
export type AccessDecision =
  | { status: "allowed"; level: PersonLevel }
  | { status: "denied"; code: string; message: string };

/**
 * What an invocation tells `dispatch` besides its actor. `readOnly` is true for a view, whoever asks. `access` is the
 * decision of the route, asked again before each write call of a person, so access that lapsed mid-invocation stops it.
 */
export type CallContext = {
  readOnly?: boolean;
  access?: (() => AccessDecision) | undefined;
  reads?: ChangeSetBuilder;
  /** Sees the status the kernel wrote for the call, including `unknown`. */
  onCall?: ((record: { status: string; code?: string }) => void) | undefined;
};

/** An invocation is read-only when its actor is a reader, or when the route asks for a read-only one. */
export function isReadOnly(actor: InvocationActor, readOnly = false): boolean {
  return readOnly || (actor.kind === "person" && actor.level === "reader");
}

function actorId(actor: InvocationActor): NonNullable<AuditEvent["actorId"]> {
  switch (actor.kind) {
    case "person":
      return actor.userId;
    case "flow":
      return `flow:${actor.flowId}`;
    case "lifecycle":
      return "kernel";
  }
}

/** Reads the actor that an action row stores. A row that no longer parses is attributed to the kernel. */
function storedActor(text: unknown): InvocationActor {
  try {
    const actor = JSON.parse(String(text)) as InvocationActor;
    if (actor.kind === "person" || actor.kind === "flow" || actor.kind === "lifecycle") return actor;
  } catch {}
  return { kind: "lifecycle" };
}

const BINDING = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MAX_PROPOSED = 100;
const ACTION_FIELDS = "a.id, a.grant_id AS grantId, a.method, a.args, a.state";
type ReadRefs = Pick<Observation, "processId" | "grantId" | "resourceId">;

function actionFrom(row: Record<string, unknown>): Action {
  return { ...row, args: JSON.parse(row.args as string) } as Action;
}

const ACTION_SCOPE = "g.app_id AS appId, w.owner_id AS ownerId";
const NO_POLICY = () => policySnapshot(undefined);

function scopedAction({ appId, ownerId, ...row }: Record<string, unknown>) {
  return { action: actionFrom(row), appId: appId as string, ownerId: ownerId as string | null };
}

/** The refusals that a guest can see. Each one is a code and a short message. */
export const REFUSALS = {
  unknown_process: "Proceso desconocido.",
  process_stopped: "El proceso está detenido.",
  no_grant: "No hay una grant para ese binding.",
  grant_revoked: "La grant fue revocada.",
  resource_disabled: "El tipo de recurso está desactivado.",
  unknown_method: "El tipo de recurso no tiene ese método.",
  method_not_granted: "La grant no permite ese método.",
  invalid_arguments: "Argumentos no válidos.",
  action_limit: "La grant alcanzó el límite de acciones pendientes.",
  disk_full: "Espacio libre insuficiente en el volumen de datos.",
  read_only_caller: "La invocación es de solo lectura.",
  approval_required: "La configuración de la app necesita una grant sin aprobación manual.",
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
  clock?: () => number;
  /** The one source policy reader. Recipient checks read it on every read. */
  sources?: ReturnType<typeof sourcePolicy>;
  agentProfiles?: readonly AgentProfile[];
  /** Limits and timings of the live views. The defaults are the ones of ADR 0020. */
  live?: Pick<LiveHubOptions, "limits" | "windowMs" | "recheckMs" | "sweepMs">;
};

function diskFreeAt(path: string): () => number {
  if (path === ":memory:") return () => 1;
  const dir = dirname(path);
  return () => {
    const fs = statfsSync(dir);
    return fs.blocks > 0 ? fs.bavail / fs.blocks : 0;
  };
}

/** The key of the writer gate of an App. The gate belongs to the App and not to a process. */
export const gateKey = (org: OrgId, app: AppId) => `${org}:${app}`;

export class Store {
  #db: DatabaseSync;
  #limits: HostLimits;
  #freeDiskFraction: () => number;
  #sql = new SqlPool();
  #pendingSqlOutcomes = new Map<string, (() => unknown)[]>();
  #appState: string;
  #policy: Policy;
  #audit: Audit;
  #changeHashes: ChangeHashes;
  #callProcess: StatementSync;
  #callGrant: StatementSync;
  #advanceApp: StatementSync;
  #advanceResource: StatementSync;
  #appSequence: StatementSync;
  #grantedSequences: StatementSync;
  #agentProfiles: readonly AgentProfile[];
  /** Admits the invocations of each App, and the application of its approved actions. */
  readonly gates = new AppGates();
  readonly identity: IdentityStore;
  readonly chats: ChatStore;
  readonly chatShares: ChatShares;
  readonly appAccess: AppAccess;
  /** The live views of the kernel. Committed write sets reach it, and the Shell and the App Gateway open streams on it. */
  readonly live: LiveHub;
  readonly appDrafts: AppDrafts;
  readonly compositions: Compositions;
  readonly blueprints: Blueprints;
  readonly flows: Flows;

  constructor(path: string, options: StoreOptions = {}) {
    this.#limits = { ...DEFAULT_HOST_LIMITS, ...options.limits };
    this.#freeDiskFraction = options.freeDiskFraction ?? diskFreeAt(path);
    this.#appState = join(dirname(path), "app-state");
    this.#agentProfiles = options.agentProfiles ?? agentProfiles({});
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
    this.chats = new ChatStore(this.#db, (user, name) => this.createWorkspace(user, name));
    const sources = () => policySnapshot(options.sources);
    this.chatShares = new ChatShares(
      this.#db,
      this.chats,
      new RecipientGrants(this.#db, this.#audit, "chat_share", sources),
    );
    this.live = new LiveHub({
      ...options.live,
      audit: (org, kind, subject, detail, actor) => void this.#appendAudit(org, kind, subject, detail, actor),
      sequences: (org, app) => this.changeSequences(org, app),
    });
    // A Shell does not serve a published App, so a publish ends the live views of that App there. An unpublish or a
    // change of its sign-in ends its App sessions, and with them its live views on the App Gateway.
    this.appAccess = new AppAccess(
      this.#db,
      (...args) => this.#appendAudit(...args),
      options.clock,
      (org, app, reason) => void this.live.end({ org, app }, reason),
    );
    const provisionChecklist: ProvisionChecklist = (user, workspaceId, spec, seed) =>
      this.#write(() => {
        const { entry, files } = compileChecklist(spec, seed !== undefined);
        const bundle = this.uploadBundle(user, entry, files, workspaceId);
        const app = this.createApp(user, spec.title, workspaceId, bundle.id, "container");
        const resource = this.createResource(user, workspaceId, "kv");
        this.createGrant(user, app.id, resource.id, "ITEMS", ["get", "put"]);
        if (seed) {
          applyGrowth(this.#db, user.orgId, { kind: "seed", resourceId: resource.id }, () => {
            recordRequirements(this.#db, user.orgId, { kind: "app", id: app.id }, seed.requirements);
            recordRequirements(this.#db, user.orgId, { kind: "resource", id: resource.id }, seed.requirements);
          });
          kv.methods.put.run(this.#db, { org: user.orgId, id: resource.id }, [
            "items",
            seed.rows.map((text) => ({ text, done: false })),
          ]);
        }
        return app.id;
      });
    this.appDrafts = new AppDrafts(this.#db, provisionChecklist);
    this.compositions = new Compositions(this.#db, sources, (user, workspaceId, spec, sourced) => {
      const bundle = this.uploadBundle(user, compositionEntry, compileComposition(spec), workspaceId);
      const app = this.createApp(user, spec.title, workspaceId, bundle.id, "container");
      const state = this.createResource(user, workspaceId, "kv");
      this.createGrant(user, app.id, state.id, "STATE", ["get", "put"]);
      const resource = sourced ? this.createResource(user, workspaceId, "kv") : undefined;
      if (resource) this.createGrant(user, app.id, resource.id, "SALES", ["get"]);
      return { appId: app.id, stateId: state.id, resourceId: resource?.id ?? null };
    });
    this.blueprints = new Blueprints(
      this.#db,
      this.chats,
      provisionChecklist,
      this.#audit,
      new RecipientGrants(this.#db, this.#audit, "blueprint_share", sources),
    );
    try {
      this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL");
      migrate(this.#db);
      const secret = this.#db.prepare("SELECT secret FROM change_hash_key WHERE id = 1").get()?.secret;
      if (!(secret instanceof Uint8Array)) throw new Error("Falta la clave del registro de cambios.");
      this.#changeHashes = new ChangeHashes(secret);
      this.#callProcess = this.#db.prepare("SELECT app_id, state FROM process WHERE org_id = ? AND id = ?");
      this.#callGrant = this.#db.prepare(
        `SELECT g.id AS grant_id, g.approval, g.methods, r.id AS resource_id, r.type FROM capability_grant g
        JOIN resource r ON r.org_id = g.org_id AND r.id = g.resource_id
        WHERE g.org_id = ? AND g.app_id = ? AND g.binding = ? AND g.revoked_at IS NULL`,
      );
      this.#advanceApp = this.#db.prepare(
        "UPDATE app SET change_sequence = change_sequence + 1 WHERE org_id = ? AND id = ?",
      );
      this.#advanceResource = this.#db.prepare(
        "UPDATE resource SET change_sequence = change_sequence + 1 WHERE org_id = ? AND id = ?",
      );
      this.#appSequence = this.#db.prepare("SELECT change_sequence FROM app WHERE org_id = ? AND id = ?");
      this.#grantedSequences = this.#db.prepare(
        `SELECT r.id, r.change_sequence FROM resource r
        WHERE r.org_id = ? AND r.id IN (
          SELECT resource_id FROM capability_grant WHERE org_id = ? AND app_id = ? AND revoked_at IS NULL)`,
      );
      this.flows = new Flows(this.#db, this.#audit, this.#changeHashes, options.clock);
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  async close(): Promise<void> {
    this.live.close();
    this.flows.close();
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

  agentProfiles(org: OrgId) {
    const disabled = this.#policy.disabledAgentProfiles(org);
    return this.#agentProfiles.filter(({ id }) => id === defaultAgentProfileId || !disabled.has(id));
  }

  isAgentProfileOff(org: OrgId, id: string) {
    return id !== defaultAgentProfileId && this.#policy.disabledAgentProfiles(org).has(id);
  }

  setAgentProfile(scope: Scope, id: unknown, enabled: unknown) {
    const { org, actor } = scopeOf(scope);
    if (typeof id !== "string" || typeof enabled !== "boolean") throw new StoreInputError("Agente o estado no válido.");
    if (id === defaultAgentProfileId && !enabled) {
      throw new StoreInputError("El agente predeterminado no se puede desactivar.");
    }
    const detail = { id, enabled };
    return transaction(this.#db, () => {
      if (!this.#agentProfiles.some((profile) => profile.id === id) && !this.chats.pinsProfile(org, id)) {
        throw new StoreInputError("Agente o estado no válido.");
      }
      this.#policy.setAgentProfile(org, id, enabled);
      this.#appendAudit(org, "admin.agent_profile", org, detail, actor ?? undefined);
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

  /**
   * Gives a workspace to another member of the org. After the commit, the former owner's Gateway streams of each App
   * in the workspace end, so a write that follows tells them nothing. An out-of-band change waits for the recheck.
   */
  giveWorkspace(org: OrgId, workspaceId: WorkspaceId, nextOwner: UserId): void {
    const previous = this.#write(() => {
      const row = this.#db
        .prepare("SELECT owner_id AS ownerId FROM workspace WHERE org_id = ? AND id = ?")
        .get(org, workspaceId) as { ownerId: string | null } | undefined;
      if (!row?.ownerId) throw new StoreInputError("Workspace no disponible.");
      if (row.ownerId === nextOwner) return;
      if (!this.#db.prepare("SELECT 1 FROM user WHERE org_id = ? AND id = ?").get(org, nextOwner)) {
        throw new StoreInputError("Usuario no disponible.");
      }
      this.#db
        .prepare("UPDATE workspace SET owner_id = ? WHERE org_id = ? AND id = ?")
        .run(nextOwner, org, workspaceId);
      return row.ownerId as UserId;
    });
    if (!previous) return;
    for (const row of this.#db
      .prepare("SELECT id FROM app WHERE org_id = ? AND workspace_id = ?")
      .all(org, workspaceId)) {
      this.live.end({ org, app: row.id as AppId, user: previous }, "access_lost");
    }
  }

  createWorkspace(scope: Scope, rawName: unknown): Workspace {
    const { org, actor } = scopeOf(scope);
    const workspace = { id: randomUUID() as WorkspaceId, name: nameFrom(rawName) };
    return this.#write(() => {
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

  #write<T>(write: () => T): T {
    return this.#db.isTransaction ? write() : transaction(this.#db, write);
  }

  uploadBundle(scope: Scope, entry: unknown, files: unknown, rawWorkspaceId?: unknown): { id: BundleId } {
    const { org, actor } = scopeOf(scope);
    const bundle = canonicalBundle(entry, files);
    return this.#write(() => {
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
    return this.#write(() => {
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
    return this.#write(() => {
      const workspaceId = this.#ownedWorkspace(scope, rawWorkspaceId);
      const resource: Resource = { id: randomUUID() as ResourceId, workspaceId, type };
      this.#db
        .prepare("INSERT INTO resource (org_id, id, workspace_id, type) VALUES (?, ?, ?, ?)")
        .run(org, resource.id, workspaceId, type);
      this.#appendAudit(org, "resource.create", resource.id, { type }, actor ?? undefined);
      return resource;
    });
  }

  createGrant(
    scope: Scope,
    appId: unknown,
    resourceId: unknown,
    binding: unknown,
    methods: unknown,
    approval: unknown = "auto",
  ): Grant {
    const { org, actor } = scopeOf(scope);
    if (typeof binding !== "string" || !BINDING.test(binding)) throw new StoreInputError("Binding no válido.");
    if (approval !== "auto" && approval !== "manual") throw new StoreInputError("Aprobación no válida.");
    if (
      !Array.isArray(methods) ||
      methods.length === 0 ||
      !methods.every((method) => typeof method === "string") ||
      new Set(methods).size !== methods.length
    ) {
      throw new StoreInputError("Métodos no válidos.");
    }
    return this.#write(() => {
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
        approval,
      };
      applyGrowth(
        this.#db,
        org,
        {
          kind: "grant",
          appId: grant.appId,
          resourceId: grant.resourceId,
          type: resource.type as string,
          methods: grant.methods,
        },
        () => {
          this.#db
            .prepare(
              "INSERT INTO capability_grant (org_id, id, app_id, resource_id, binding, methods, approval) VALUES (?, ?, ?, ?, ?, ?, ?)",
            )
            .run(org, grant.id, grant.appId, grant.resourceId, binding, JSON.stringify(grant.methods), approval);
          this.#appendAudit(
            org,
            "grant.create",
            grant.id,
            {
              appId: grant.appId,
              resourceId: grant.resourceId,
              binding,
              approval,
              ...this.#lifecycleChange(org, grant.appId),
            },
            actor ?? undefined,
          );
        },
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
                `SELECT g.id, g.app_id AS appId, g.resource_id AS resourceId, g.binding, g.methods, g.approval
                FROM capability_grant g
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
      this.#appendAudit(
        org,
        "grant.revoke",
        grantId as string,
        this.#lifecycleChange(org, row.appId as AppId),
        actor ?? undefined,
      );
      const proposed = this.#db
        .prepare("SELECT id FROM action WHERE org_id = ? AND grant_id = ? AND state = 'proposed'")
        .all(org, grantId as string);
      for (const action of proposed) {
        this.#moveAction(org, action.id as ActionId, "denied", actor ?? "local-owner", "grant_revoked");
      }
      return { ...row, methods: JSON.parse(row.methods as string) } as Grant;
    });
  }

  /**
   * Answers, for one request, which requirement bars the caller from an App's actions: its opaque reference, or null.
   * The workspace owner always passes. Everyone else needs `verifyRequirements` over the App's effective requirements.
   * The bar reads the grant graph once, on first use. Ask for a new bar to see what an action changed.
   */
  #actionBar(scope: Scope, snapshot: () => PolicySnapshot) {
    const { org, actor } = scopeOf(scope);
    const verdicts = new Map<string, string | null>();
    let policy: PolicySnapshot | undefined;
    let graph: RequirementGraph | undefined;
    const unmet = (appId: string) => {
      graph ??= requirementGraph(this.#db, org);
      const requirements = graph.effective(appId);
      if (requirements.length === 0) return null;
      policy ??= snapshot();
      const recipient: Recipient =
        typeof scope === "string"
          ? { user: { orgId: scope, id: "" as UserId }, workspaceIds: [] }
          : recipientOf(this.#db, scope);
      const failed = requirements.find((item) => !verifyRequirements(recipient, [item], policy as PolicySnapshot));
      return failed ? requirementRef(failed) : null;
    };
    return (appId: string, ownerId: string | null): string | null => {
      if (ownerId === actor) return null;
      const known = verdicts.get(appId);
      if (known !== undefined) return known;
      const bar = unmet(appId);
      verdicts.set(appId, bar);
      return bar;
    };
  }

  listActions(scope: Scope, workspaceId?: unknown, snapshot: () => PolicySnapshot = NO_POLICY): Action[] {
    const { org, actor } = scopeOf(scope);
    const admin = typeof scope !== "string" && scope.role === "admin";
    if (workspaceId !== undefined) {
      if (
        typeof workspaceId !== "string" ||
        !this.#db
          .prepare("SELECT 1 FROM workspace WHERE org_id = ? AND id = ? AND (? OR owner_id IS ?)")
          .get(org, workspaceId, Number(admin), actor)
      ) {
        throw new StoreInputError("Workspace no disponible.");
      }
    }
    const barred = this.#actionBar(scope, snapshot);
    return this.#db
      .prepare(`SELECT ${ACTION_FIELDS}, ${ACTION_SCOPE} FROM action a
        JOIN capability_grant g ON g.org_id = a.org_id AND g.id = a.grant_id
        JOIN resource r ON r.org_id = g.org_id AND r.id = g.resource_id
        JOIN workspace w ON w.org_id = r.org_id AND w.id = r.workspace_id
        WHERE a.org_id = ? AND (? OR w.owner_id IS ?) AND (? IS NULL OR w.id = ?)
        ORDER BY a.rowid`)
      .all(
        org,
        Number(admin),
        actor,
        (workspaceId as string | undefined) ?? null,
        (workspaceId as string | undefined) ?? null,
      )
      .map((row) => {
        const { action, appId, ownerId } = scopedAction(row);
        return barred(appId, ownerId) === null ? action : { ...action, args: [] };
      });
  }

  async decideAction(
    scope: Scope,
    id: unknown,
    decision: unknown,
    snapshot: () => PolicySnapshot = NO_POLICY,
  ): Promise<Action> {
    if (decision !== "approve" && decision !== "deny" && decision !== "retry" && decision !== "drop") {
      throw new StoreInputError("Decisión de acción no válida.");
    }
    const { org, actor } = scopeOf(scope);
    const admin = typeof scope !== "string" && scope.role === "admin";
    const barred = this.#actionBar(scope, snapshot);
    const outcome = transaction(this.#db, () => {
      const row =
        typeof id === "string" &&
        this.#db
          .prepare(`SELECT ${ACTION_FIELDS}, ${ACTION_SCOPE} FROM action a
          JOIN capability_grant g ON g.org_id = a.org_id AND g.id = a.grant_id
          JOIN resource r ON r.org_id = g.org_id AND r.id = g.resource_id
          JOIN workspace w ON w.org_id = r.org_id AND w.id = r.workspace_id
          WHERE a.org_id = ? AND a.id = ? AND (? OR w.owner_id IS ?)`)
          .get(org, id, Number(admin), actor);
      if (!row) throw new StoreInputError("Acción no disponible.");
      const { action, appId, ownerId } = scopedAction(row);
      const bar = barred(appId, ownerId);
      if (bar !== null) {
        this.#appendAudit(org, "action.refused", action.id, { requirement: bar }, actor ?? undefined);
        return null;
      }
      if (decision === "approve" && ["approved", "applying", "applied", "failed"].includes(action.state)) {
        return { action, apply: false, appId };
      }
      const expected = decision === "retry" || decision === "drop" ? "unknown" : "proposed";
      if (action.state !== expected) throw new StoreInputError("Transición de acción no permitida.");
      const apply = decision === "approve" || decision === "retry";
      action.state = this.#moveAction(org, action.id, apply ? "approved" : "denied", actor ?? "local-owner", decision);
      return { action, apply, appId };
    });
    if (!outcome) throw new StoreInputError(SOURCES_DENIED);
    if (!outcome.apply) return outcome.action;
    const applied = await this.#applyAction(org, outcome.action);
    const owner = this.#db
      .prepare(`SELECT w.owner_id AS ownerId FROM app a
        JOIN workspace w ON w.org_id = a.org_id AND w.id = a.workspace_id
        WHERE a.org_id = ? AND a.id = ?`)
      .get(org, outcome.appId);
    const stillBarred =
      !owner || this.#actionBar(scope, snapshot)(outcome.appId, owner.ownerId as string | null) !== null;
    return stillBarred ? { ...applied, args: [] } : applied;
  }

  async recoverActions(): Promise<void> {
    const approved = transaction(this.#db, () => {
      this.#reconcileSqlEffects();
      const applying = this.#db.prepare("SELECT org_id, id FROM action WHERE state = 'applying'").all();
      for (const row of applying) {
        this.#moveAction(row.org_id as OrgId, row.id as ActionId, "unknown", "kernel", "recovery");
      }
      return this.#db.prepare(`SELECT a.org_id, ${ACTION_FIELDS} FROM action a WHERE a.state = 'approved'`).all();
    });
    this.#pendingSqlOutcomes.clear();
    for (const { org_id, ...row } of approved) await this.#applyAction(org_id as OrgId, actionFrom(row));
  }

  #unresolvedSqlEffects(org: OrgId | null = null) {
    return this.#db
      .prepare(`WITH outcomes AS MATERIALIZED (
      SELECT org_id, detail ->> '$.callId' AS call_id
      FROM audit_event
      WHERE kind = 'capability.call' AND detail ->> '$.callId' IS NOT NULL AND (? IS NULL OR org_id = ?)
    )
    SELECT e.org_id, e.detail ->> '$.callId' AS call_id, e.subject_id AS process_id, e.detail, e.at, p.app_id
      FROM audit_event e JOIN process p ON p.org_id = e.org_id AND p.id = e.subject_id
      LEFT JOIN outcomes o ON o.org_id = e.org_id AND o.call_id = e.detail ->> '$.callId'
      WHERE e.kind = 'capability.effect.start' AND e.detail ->> '$.callId' IS NOT NULL
        AND (? IS NULL OR e.org_id = ?) AND o.call_id IS NULL`)
      .all(org, org, org, org);
  }

  #reconcileSqlEffects() {
    const effects = this.#unresolvedSqlEffects();
    // An old worker already holding this lock can finish before we publish its unknown write.
    const paths = new Set(effects.map(({ org_id, app_id }) => this.#sqlPath(org_id as OrgId, app_id as AppId)));
    for (const path of paths) fenceSqlWrites(path);
    for (const effect of effects) {
      const org = effect.org_id as OrgId;
      const app = effect.app_id as AppId;
      const detail = JSON.parse(effect.detail as string) as {
        binding: string;
        actor: InvocationActor;
        actionId?: ActionId;
      };
      const actor = detail.actor ?? { kind: "lifecycle" };
      this.#recordCall(
        org,
        effect.process_id as ProcessId,
        detail.binding,
        "exec",
        {
          status: "error",
          code: "sql_worker",
          message: "El worker de SQL se detuvo.",
        },
        {
          actor,
          actionId: detail.actionId,
          callId: effect.call_id as string,
          unknown: true,
          writeSet: { orgId: org, appId: app, entries: [{ kind: "app" }] },
        },
      );
    }
  }

  /** Reconcile completed SQL effects before admitting more work from the App. */
  reconcileAppSqlEffects(org: OrgId, app: AppId): boolean {
    const key = gateKey(org, app);
    const pending = this.#pendingSqlOutcomes.get(key);
    if (!pending) return true;
    try {
      transaction(this.#db, () => {
        for (const record of pending) record();
      });
      this.#pendingSqlOutcomes.delete(key);
      return true;
    } catch {
      return false;
    }
  }

  #moveAction(
    org: OrgId,
    id: ActionId,
    to: ActionState,
    actor: NonNullable<AuditEvent["actorId"]>,
    reason: string,
    proposal?: { grantId: GrantId; processId: ProcessId; method: string; args: JsonValue[]; actor: InvocationActor },
  ): ActionState {
    const row = this.#db.prepare("SELECT state FROM action WHERE org_id = ? AND id = ?").get(org, id);
    const from = (row?.state as ActionState | undefined) ?? null;
    const state = transition(from, to);
    if (proposal && from === null) {
      this.#db
        .prepare(
          "INSERT INTO action (org_id, id, grant_id, process_id, method, args, state, actor) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          org,
          id,
          proposal.grantId,
          proposal.processId,
          proposal.method,
          JSON.stringify(proposal.args),
          state,
          JSON.stringify(proposal.actor),
        );
    } else {
      this.#db.prepare("UPDATE action SET state = ? WHERE org_id = ? AND id = ?").run(state, org, id);
    }
    this.#appendAudit(org, "action.transition", id, { from, to: state, reason }, actor);
    return state;
  }

  /**
   * Records a new process and returns what a driver needs to start it: the code and the binding names. The start is a
   * write to the whole App, and `changes` is its write set. The live views hear of it only once the process runs, from
   * the caller, so that a start that fails refreshes no view.
   */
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
    changes: ChangeSet;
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
      const changes: ChangeSet = { orgId: org, appId: process.appId, entries: [{ kind: "app" }] };
      this.#db
        .prepare("INSERT INTO process (org_id, id, app_id, state) VALUES (?, ?, ?, 'running')")
        .run(org, process.id, process.appId);
      this.#appendAudit(
        org,
        "process.start",
        process.id,
        {
          appId: process.appId,
          bindings,
          lifecycle: true,
          writeSet: this.#advanceChanges(changes, false),
        },
        actor ?? undefined,
      );
      const { entry } = JSON.parse(manifest?.manifest as string) as { entry: string };
      return {
        process,
        workspaceId: app.workspace_id as WorkspaceId,
        runtime: app.runtime as App["runtime"],
        bundle: { id: bundleId, entry, files },
        bindings,
        limits: this.#policy.processLimits(org),
        changes,
      };
    });
  }

  /** Whether `init` has still to run for this Bundle of the App. */
  initPending(org: OrgId, appId: AppId, bundleId: BundleId): boolean {
    const row = this.#db.prepare("SELECT init_bundle FROM app WHERE org_id = ? AND id = ?").get(org, appId);
    return row?.init_bundle !== bundleId;
  }

  /** Records that `init` is done for this Bundle: it succeeded, or the App has none. */
  recordInit(org: OrgId, appId: AppId, bundleId: BundleId): void {
    this.#db.prepare("UPDATE app SET init_bundle = ? WHERE org_id = ? AND id = ?").run(bundleId, org, appId);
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
   * The only path from a guest to a resource. Automatic control-plane effects commit with their audit event;
   * SQL effects write a start record before running and a result record when they finish.
   */
  async dispatch(
    org: OrgId,
    processId: ProcessId,
    binding: string,
    method: string,
    args: unknown,
    actor: InvocationActor = LOCAL_OWNER,
    context: CallContext = {},
  ): Promise<CallResult> {
    try {
      const call = this.#resolveCall(org, processId, binding, method, args);
      if (!("implementation" in call)) {
        return transaction(this.#db, () =>
          this.#recordCall(org, processId, binding, method, call, { actor, onCall: context.onCall }),
        );
      }
      const { implementation, appId, resourceId, grantId, approval, args: parsed } = call;
      if (
        !this.compositions.permitsResource(
          org,
          appId,
          resourceId,
          actor.kind === "person" ? actor.userId : undefined,
          !!implementation.write,
        )
      ) {
        return transaction(this.#db, () =>
          this.#recordCall(org, processId, binding, method, refuse("no_grant"), { actor, onCall: context.onCall }),
        );
      }
      if (!this.reconcileAppSqlEffects(org, appId)) return refuse("internal");
      if (implementation.write) {
        // Before the approval branch, so that a call of a read-only invocation never proposes an action.
        const refused = this.#refuseWrite(actor, context);
        if (refused) {
          return transaction(this.#db, () =>
            this.#recordCall(org, processId, binding, method, refused, { actor, onCall: context.onCall }),
          );
        }
      }
      if (implementation.write && approval === "manual" && actor.kind === "lifecycle") {
        // Nobody is there to approve the write of `init`, and a pending action would let `init` finish with no schema.
        return transaction(this.#db, () =>
          this.#recordCall(org, processId, binding, method, refuse("approval_required"), {
            actor,
            onCall: context.onCall,
          }),
        );
      }
      if (implementation.write && approval === "manual") {
        return transaction(this.#db, () => {
          if (!parseJsonValue([{ args: parsed }]).ok) {
            return this.#recordCall(org, processId, binding, method, refuse("invalid_arguments"), {
              actor,
              onCall: context.onCall,
            });
          }
          const count = this.#db
            .prepare("SELECT count(*) AS count FROM action WHERE org_id = ? AND grant_id = ? AND state = 'proposed'")
            .get(org, grantId)?.count;
          if (Number(count) >= MAX_PROPOSED) {
            return this.#recordCall(org, processId, binding, method, refuse("action_limit"), {
              actor,
              onCall: context.onCall,
            });
          }
          const actionId = randomUUID() as ActionId;
          this.#markFlow(org, actor);
          this.#moveAction(org, actionId, "proposed", "kernel", "call", {
            grantId,
            processId,
            method,
            args: parsed,
            actor,
          });
          return this.#recordCall(
            org,
            processId,
            binding,
            method,
            { status: "pending", actionId },
            {
              actor,
              onCall: context.onCall,
            },
          );
        });
      }
      const refs = { processId, grantId, resourceId };
      if ("sql" in implementation)
        return await this.#dispatchSql(
          org,
          refs,
          binding,
          implementation.sql,
          appId,
          parsed,
          actor,
          context.reads,
          context.onCall,
        );
      return transaction(this.#db, () => {
        if (implementation.write) this.#markFlow(org, actor);
        const result = this.#runControl(implementation, org, resourceId, parsed);
        const entry = this.#kvChange(org, resourceId, implementation, parsed, result);
        if (entry && implementation.read) context.reads?.add(entry);
        return this.#recordCall(org, processId, binding, method, result, {
          actor,
          onCall: context.onCall,
          read: implementation.read ? refs : undefined,
          writeSet: entry && implementation.write ? { orgId: org, appId, entries: [entry] } : undefined,
        });
      });
    } catch {
      return refuse("internal");
    }
  }

  /** The refusal of a write call, or nothing. A person's access is asked again, so that a lapse stops the next write. */
  #refuseWrite(actor: InvocationActor, { readOnly, access }: CallContext): CallResult | undefined {
    if (isReadOnly(actor, readOnly)) return refuse("read_only_caller");
    if (actor.kind !== "person" || !access) return undefined;
    const decision = access();
    if (decision.status === "denied") return { status: "error", code: decision.code, message: decision.message };
    return decision.level === "reader" ? refuse("read_only_caller") : undefined;
  }

  /** Audits a call that the kernel refused before `dispatch`. With no actor, the event names none. */
  recordCapabilityRefusal(
    org: OrgId,
    processId: ProcessId,
    binding: string,
    method: string,
    code: string,
    actor?: InvocationActor,
  ): void {
    if (this.#freeDiskFraction() < this.#limits.minFreeDiskFraction) return;
    transaction(this.#db, () => {
      const detail: Record<string, JsonValue> = { binding, method, status: "error", code };
      if (actor) detail.actor = actor;
      this.#appendAudit(org, "capability.call", processId, detail, actor && actorId(actor));
    });
  }

  #recordCall(
    org: OrgId,
    process: ProcessId,
    binding: string,
    method: string,
    result: CallResult,
    {
      actor,
      read,
      callId,
      actionId,
      writeSet,
      unknown,
      onCall,
    }: {
      actor: InvocationActor;
      writeSet?: ChangeSet | undefined;
      unknown?: boolean | undefined;
      read?: ReadRefs | undefined;
      callId?: string | undefined;
      actionId?: ActionId | undefined;
      onCall?: CallContext["onCall"];
    },
  ) {
    const detail: Record<string, JsonValue> = { binding, method, status: result.status };
    if (callId) detail.callId = callId;
    if (writeSet) {
      detail.writeSet = this.#advanceChanges(writeSet);
      if (actor.kind === "lifecycle") detail.lifecycle = true;
    }
    if (result.status === "pending") detail.actionId = result.actionId;
    else if (actionId) detail.actionId = actionId;
    if (result.status === "error") {
      detail.code = result.code;
      if (unknown) detail.status = "unknown";
    }
    detail.actor = actor;
    const sequence = this.#appendAudit(org, "capability.call", process, detail, actorId(actor));
    if (read && result.status === "done") {
      this.#db
        .prepare("INSERT INTO observation (org_id, sequence, process_id, grant_id, resource_id) VALUES (?, ?, ?, ?, ?)")
        .run(org, sequence, read.processId, read.grantId, read.resourceId);
    }
    onCall?.({
      status: String(detail.status),
      ...(typeof detail.code === "string" ? { code: detail.code } : {}),
    });
    return result;
  }

  #markFlow(org: OrgId, actor: InvocationActor) {
    if (actor.kind === "flow") markFlowEffect(this.#db, org, actor.stepId);
  }

  /** Advances the change sequences of a write set and, unless the caller does it later, tells the live views. */
  #advanceChanges(writeSet: ChangeSet, announce = true): JsonValue {
    const { orgId, appId, entries } = writeSet;
    this.#advanceApp.run(orgId, appId);
    const resources = new Set<string>();
    for (const entry of entries) {
      if ("resourceId" in entry) resources.add(entry.resourceId);
    }
    for (const resource of resources) this.#advanceResource.run(orgId, resource);
    // The transaction that holds this write set is synchronous, so the microtask runs after it commits or rolls back.
    // A write that rolled back makes at most one spurious `stale`. A write that committed is never missed.
    if (announce) queueMicrotask(() => this.live.written(writeSet));
    return { orgId, appId, entries: [...entries] };
  }

  /** The change sequences that a render of an App can depend on: its own, and those of each resource it has a grant to. */
  changeSequences(org: OrgId, app: AppId): ChangeSequences {
    const row = this.#appSequence.get(org, app);
    const resources = new Map<string, number>();
    for (const resource of this.#grantedSequences.all(org, org, app)) {
      resources.set(resource.id as string, Number(resource.change_sequence));
    }
    return { app: Number(row?.change_sequence ?? 0), resources };
  }

  #lifecycleChange(org: OrgId, appId: AppId) {
    return { lifecycle: true, writeSet: this.#advanceChanges({ orgId: org, appId, entries: [{ kind: "app" }] }) };
  }

  #kvChange(
    org: OrgId,
    resource: string,
    method: Extract<ResourceMethod, { run: unknown }>,
    args: JsonValue[],
    result: CallResult,
  ): ChangeEntry | undefined {
    if (result.status !== "done") return;
    if (method.kvChange === "resource") return { kind: "kv-resource", resourceId: resource };
    return this.#changeHashes.kvKey(org, resource, args[0] as string);
  }

  #addSqlTables(changes: ChangeSetBuilder, org: OrgId, app: AppId, tables: string[] | null) {
    if (tables === null) changes.add({ kind: "app" });
    else for (const table of tables) changes.add(this.#changeHashes.table(org, app, table));
  }

  #sqlWriteSet(org: OrgId, app: AppId, { tables }: SqlOutcome): ChangeSet | undefined {
    if (tables === undefined) return;
    const changes = new ChangeSetBuilder(org, app);
    this.#addSqlTables(changes, org, app, tables);
    return changes.seal();
  }

  #startSqlEffect(
    org: OrgId,
    process: ProcessId,
    binding: string,
    actor: InvocationActor,
    actionId?: ActionId,
  ): string {
    const callId = randomUUID();
    this.#markFlow(org, actor);
    const detail = { binding, method: "exec", callId, actor, ...(actionId && { actionId }) };
    this.#appendAudit(org, "capability.effect.start", process, detail, actorId(actor));
    return callId;
  }

  async #dispatchSql(
    org: OrgId,
    refs: ReadRefs,
    binding: string,
    mode: SqlMode,
    app: AppId,
    args: JsonValue[],
    actor: InvocationActor,
    reads?: ChangeSetBuilder,
    onCall?: CallContext["onCall"],
  ) {
    const callId =
      mode === "exec" ? this.#durable(() => this.#startSqlEffect(org, refs.processId, binding, actor)) : undefined;
    const outcome = await this.#runSql(org, app, mode, args);
    if (mode === "query" && reads && outcome.tables !== undefined) {
      this.#addSqlTables(reads, org, app, outcome.tables);
    }
    const record = (recorded: SqlOutcome) =>
      this.#recordCall(org, refs.processId, binding, mode, recorded.result, {
        actor,
        read: mode === "query" ? refs : undefined,
        writeSet: callId ? this.#sqlWriteSet(org, app, recorded) : undefined,
        unknown: callId !== undefined && recorded.lost === true,
        callId,
        onCall,
      });
    return callId
      ? this.#completeSqlEffect(org, app, outcome, record, () => onCall?.({ status: "unknown", code: "internal" }))
      : transaction(this.#db, () => record(outcome));
  }

  #completeSqlEffect<T>(
    org: OrgId,
    app: AppId,
    outcome: SqlOutcome,
    record: (outcome: SqlOutcome) => T,
    onUnresolved?: () => void,
  ): T {
    try {
      return transaction(this.#db, () => record(outcome));
    } catch {
      // Retry the control transaction. The worker has already finished.
    }
    try {
      return transaction(this.#db, () => record(outcome));
    } catch {
      const recordUnknown = () => record({ result: refuse("internal"), tables: null, lost: true });
      try {
        return transaction(this.#db, recordUnknown);
      } catch (error) {
        const key = gateKey(org, app);
        const pending = this.#pendingSqlOutcomes.get(key) ?? [];
        pending.push(recordUnknown);
        this.#pendingSqlOutcomes.set(key, pending);
        onUnresolved?.();
        throw error;
      }
    }
  }

  #durable<T>(write: () => T): T {
    this.#db.exec("PRAGMA synchronous = FULL");
    try {
      return transaction(this.#db, write);
    } finally {
      this.#db.exec("PRAGMA synchronous = NORMAL");
    }
  }

  #sqlPath(org: OrgId, app: AppId) {
    return join(this.#appState, `${org}-${app}.sqlite`);
  }

  #runSql(org: OrgId, app: AppId, mode: SqlMode, args: JsonValue[]) {
    return this.#sql.run({ path: this.#sqlPath(org, app), mode, args });
  }

  /** What an invocation of an org may wait for: the org's bounds, and the time that an invoke may run. */
  gateWait(org: OrgId, actor: string, startMs: number): () => GateWait {
    return () => ({
      actor,
      queue: this.#policy.limit(org, "appInvokeQueue"),
      perActor: this.#policy.limit(org, "appInvokeQueuePerActor"),
      startMs,
    });
  }

  /** Applies an approved action as a writer of its App, so it never runs beside an invocation. */
  async #applyAction(org: OrgId, action: Action): Promise<Action> {
    const grant = this.#db
      .prepare("SELECT app_id FROM capability_grant WHERE org_id = ? AND id = ?")
      .get(org, action.grantId);
    const release = grant ? await this.gates.acquire(gateKey(org, grant.app_id as AppId), "write") : undefined;
    try {
      return await this.#applyUnderGate(org, action);
    } finally {
      release?.();
    }
  }

  async #applyUnderGate(org: OrgId, action: Action): Promise<Action> {
    const effect = this.#durable(() => {
      const row = this.#db
        .prepare(`SELECT g.app_id, g.resource_id, g.binding, g.methods, r.type, a.process_id, a.actor
          FROM action a
          JOIN capability_grant g ON g.org_id = a.org_id AND g.id = a.grant_id AND g.revoked_at IS NULL
          JOIN app ON app.org_id = g.org_id AND app.id = g.app_id
          JOIN resource r ON r.org_id = g.org_id AND r.id = g.resource_id
          WHERE a.org_id = ? AND a.id = ?`)
        .get(org, action.id);
      const type = row && resourceType(row.type as string);
      const method = type && Object.hasOwn(type.methods, action.method) ? type.methods[action.method] : undefined;
      if (!row || !method?.write || !(JSON.parse(row.methods as string) as string[]).includes(action.method)) {
        action.state = this.#moveAction(org, action.id, "denied", "kernel", "grant_unavailable");
        return;
      }
      if (!this.#policy.enabled(org, row.type as string)) {
        action.state = this.#moveAction(org, action.id, "denied", "kernel", "resource_disabled");
        return;
      }
      if (method.addsData && this.#freeDiskFraction() < this.#limits.minFreeDiskFraction) {
        action.state = this.#moveAction(org, action.id, "denied", "kernel", "disk_full");
        return;
      }
      action.state = this.#moveAction(org, action.id, "applying", "kernel", "start");
      const process = row.process_id as ProcessId;
      const binding = row.binding as string;
      // The apply is the effect of the invocation that proposed it, not of the person who approved it.
      const actor = storedActor(row.actor);
      const callId = "sql" in method ? this.#startSqlEffect(org, process, binding, actor, action.id) : undefined;
      return {
        method,
        process,
        binding,
        callId,
        actor,
        app: row.app_id as AppId,
        resource: row.resource_id as string,
      };
    });
    if (!effect) return action;
    const { method, process, binding, callId, actor, app, resource } = effect;
    const recordOutcome = (result: CallResult, writeSet?: ChangeSet, unknown = false) => {
      this.#recordCall(org, process, binding, action.method, result, {
        actor,
        callId,
        actionId: action.id,
        writeSet,
        unknown,
      });
      if (result.status !== "error") return this.#moveAction(org, action.id, "applied", "kernel", "done");
      return this.#moveAction(org, action.id, unknown ? "unknown" : "failed", "kernel", result.code);
    };
    if ("sql" in method) {
      const outcome = await this.#runSql(org, app, method.sql, action.args);
      action.state = this.#completeSqlEffect(org, app, outcome, (recorded) =>
        recordOutcome(recorded.result, this.#sqlWriteSet(org, app, recorded), recorded.lost),
      );
    } else {
      action.state = transaction(this.#db, () => {
        const result = this.#runControl(method, org, resource, action.args);
        const entry = this.#kvChange(org, resource, method, action.args, result);
        return recordOutcome(result, entry ? { orgId: org, appId: app, entries: [entry] } : undefined);
      });
    }
    return action;
  }

  /** Whether `method` of the binding is a write for the App of a process. Unknown bindings and methods are not. */
  isWriteCall(org: OrgId, processId: ProcessId, binding: string, method: string): boolean {
    const process = this.#callProcess.get(org, processId);
    const grant = process && this.#callGrant.get(org, process.app_id as string, binding);
    const type = grant ? resourceType(grant.type as string) : undefined;
    if (!type || !Object.hasOwn(type.methods, method)) return false;
    return type.methods[method]?.write === true;
  }

  #resolveCall(
    org: OrgId,
    processId: ProcessId,
    binding: string,
    method: string,
    rawArgs: unknown,
  ):
    | CallResult
    | {
        implementation: ResourceMethod;
        appId: AppId;
        resourceId: ResourceId;
        grantId: GrantId;
        approval: Approval;
        args: JsonValue[];
      } {
    const process = this.#callProcess.get(org, processId);
    if (!process) return refuse("unknown_process");
    if (process.state !== "running") return refuse("process_stopped");
    const grant = this.#callGrant.get(org, process.app_id as string, binding);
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
      approval: grant.approval as Approval,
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
      let cutoff = new Date(now - this.#policy.retention(org) * 86_400_000).toISOString();
      for (const start of this.#unresolvedSqlEffects(org)) {
        // The durable start still has to survive a restart while the SQL effect has no outcome.
        if (typeof start.at === "string" && start.at < cutoff) cutoff = start.at;
      }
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
