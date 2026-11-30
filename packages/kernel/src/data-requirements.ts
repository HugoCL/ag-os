import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Identity } from "@ag-os/protocol";
import { enabled, granted, key, type PolicySnapshot } from "./chat-sources.ts";
import { resourceType } from "./resources.ts";

export type Subject = { kind: "chat" | "app" | "resource"; id: string };

export type Requirement = {
  kind: string;
  sourceId: string;
  sourceKey: string;
  credentialRef: string | null;
  label: string;
};

function isRequirement(value: unknown): value is Requirement {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.keys(value).length === 5 &&
    "kind" in value &&
    typeof value.kind === "string" &&
    "sourceId" in value &&
    typeof value.sourceId === "string" &&
    "sourceKey" in value &&
    typeof value.sourceKey === "string" &&
    "credentialRef" in value &&
    (typeof value.credentialRef === "string" || value.credentialRef === null) &&
    "label" in value &&
    typeof value.label === "string"
  );
}

export function parseRequirements(raw: unknown): Requirement[] | undefined {
  if (typeof raw !== "string") return;
  try {
    const value: unknown = JSON.parse(raw);
    if (Array.isArray(value) && value.every(isRequirement)) return value;
  } catch {
    return;
  }
}

export const mcpSource = ({
  sourceId,
  sourceKey,
  credentialRef,
  label,
}: Pick<Requirement, "sourceId" | "sourceKey" | "label"> & { credentialRef: string }): Requirement => ({
  kind: "mcp_source",
  sourceId,
  sourceKey,
  credentialRef,
  label,
});

export const unverifiable = (): Requirement => ({
  kind: "unverifiable",
  sourceId: "",
  sourceKey: "",
  credentialRef: null,
  label: "Fuente no verificable",
});

export type Recipient = { user: Pick<Identity, "orgId" | "id">; workspaceIds: readonly string[] };

/** Every refusal that follows a failed check says this and nothing more, so it never names a source. */
export const SOURCES_DENIED = "No tienes acceso a las fuentes de este contenido.";

export function recipientOf(db: DatabaseSync, user: Pick<Identity, "orgId" | "id">): Recipient {
  const owned = db.prepare("SELECT id FROM workspace WHERE org_id = ? AND owner_id = ?").all(user.orgId, user.id);
  return { user, workspaceIds: owned.map((row) => row.id as string) };
}

type Verifier = (recipient: Recipient, requirement: Requirement, snapshot: PolicySnapshot) => boolean;

const verifiers: Readonly<Record<string, Verifier>> = {
  mcp_source: (recipient, requirement, snapshot) =>
    requirement.credentialRef !== null &&
    recipient.workspaceIds.some((workspaceId) =>
      granted(snapshot, recipient.user, workspaceId).some(
        (source) =>
          source.id === requirement.sourceId &&
          key(source) === requirement.sourceKey &&
          source.credentialEnv === requirement.credentialRef &&
          !!enabled(snapshot, source),
      ),
    ),
  unverifiable: () => false,
};

export function verifyRequirements(
  recipient: Recipient,
  requirements: readonly Requirement[],
  snapshot: PolicySnapshot,
): boolean {
  return requirements.every(
    (requirement) =>
      Object.hasOwn(verifiers, requirement.kind) && verifiers[requirement.kind]?.(recipient, requirement, snapshot),
  );
}

/** The one rule for a sourced chat. `alias` names the chat table a query already selects from. */
export const chatIsSourced = (alias: string) =>
  `EXISTS (SELECT 1 FROM data_requirement q WHERE q.org_id = ${alias}.org_id AND q.subject_kind = 'chat' AND q.subject_id = ${alias}.id)`;

const COLUMNS = "kind, source_id AS sourceId, source_key AS sourceKey, credential_ref AS credentialRef, label";

const identity = (requirement: Requirement) =>
  JSON.stringify([requirement.kind, requirement.sourceId, requirement.sourceKey, requirement.credentialRef]);

/** The opaque reference an audit event carries in place of a source: the sha256 of the requirement's identity. */
export const requirementRef = (requirement: Requirement) =>
  createHash("sha256").update(identity(requirement)).digest("hex");

/** Runs inside the caller's transaction, so a requirement commits with the read, App, or seed that caused it. */
export function recordRequirements(
  db: DatabaseSync,
  orgId: string,
  subject: Subject,
  requirements: readonly Requirement[],
) {
  const insert = db.prepare(
    `INSERT INTO data_requirement
       (org_id, subject_kind, subject_id, kind, source_id, source_key, credential_ref, label, recorded_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
  );
  for (const { kind, sourceId, sourceKey, credentialRef, label } of requirements) {
    insert.run(orgId, subject.kind, subject.id, kind, sourceId, sourceKey, credentialRef, label, Date.now());
  }
}

export function requirementsOf(db: DatabaseSync, orgId: string, subject: Subject) {
  return db
    .prepare(
      `SELECT ${COLUMNS} FROM data_requirement
       WHERE org_id = ? AND subject_kind = ? AND subject_id = ? ORDER BY recorded_at, rowid`,
    )
    .all(orgId, subject.kind, subject.id)
    .map((row) => ({ ...row }) as Requirement);
}

type Access = { read: boolean; write: boolean };

/**
 * A method the registry marks `write` writes. Every other method reads, and one the registry does not know does both.
 * A write marked `discloses` also reads, because its result carries resource data.
 */
function access(type: string, methods: readonly string[]): Access {
  const known = resourceType(type)?.methods;
  const found = methods.map((name) => (known && Object.hasOwn(known, name) ? known[name] : undefined));
  return {
    read: found.some((method) => !method?.write || !!method.discloses),
    write: found.some((method) => !method || !!method.write),
  };
}

export type RequirementGraph = {
  /** An App's own requirements, those of every resource it holds or held a read grant to, and so on back through the Apps that write them. */
  effective(appId: string): readonly Requirement[];
  /** A resource's own requirements plus the effective requirements of every App that holds or held a write grant to it. */
  resource(resourceId: string): readonly Requirement[];
};

const node = (kind: Subject["kind"], id: string) => `${kind}:${id}`;

function append<T>(map: Map<string, T[]>, key: string, value: T) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/**
 * The org's grants and requirement rows, read once and walked in memory. It is a snapshot: build a new one to see later writes.
 * An App reaches the resources it holds or held a read grant to. A resource reaches the Apps that hold or held a write grant to it.
 * Revoked grants count. A per-App resource reaches no App, because each App holds its own copy of the data, but an App still reaches its rows.
 * Data that an App copied into a resource carries the App's requirements, so a reader of the resource inherits them.
 */
export function requirementGraph(db: DatabaseSync, orgId: string): RequirementGraph {
  const own = new Map<string, Requirement[]>();
  const rows = db
    .prepare(
      `SELECT subject_kind AS subjectKind, subject_id AS subjectId, ${COLUMNS} FROM data_requirement
       WHERE org_id = ? AND subject_kind IN ('app', 'resource') ORDER BY recorded_at, rowid`,
    )
    .all(orgId);
  for (const { subjectKind, subjectId, ...requirement } of rows) {
    const subject = node(subjectKind as Subject["kind"], subjectId as string);
    append(own, subject, requirement as Requirement);
  }

  const edges = new Map<string, string[]>();
  const grants = db
    .prepare(
      `SELECT g.app_id AS appId, g.resource_id AS resourceId, g.methods, r.type FROM capability_grant g
       JOIN resource r ON r.org_id = g.org_id AND r.id = g.resource_id
       WHERE g.org_id = ? ORDER BY g.rowid`,
    )
    .all(orgId);
  for (const grant of grants) {
    const { read, write } = access(grant.type as string, JSON.parse(grant.methods as string) as string[]);
    const app = node("app", grant.appId as string);
    const resource = node("resource", grant.resourceId as string);
    if (read) append(edges, app, resource);
    if (write && !resourceType(grant.type as string)?.perApp) append(edges, resource, app);
  }

  const memo = new Map<string, readonly Requirement[]>();
  const reachable = (start: string): readonly Requirement[] => {
    const known = memo.get(start);
    if (known) return known;
    const unique = new Map<string, Requirement>();
    const visited = new Set([start]);
    const queue = [start];
    for (const subject of queue) {
      for (const requirement of own.get(subject) ?? []) {
        if (!unique.has(identity(requirement))) unique.set(identity(requirement), requirement);
      }
      for (const next of edges.get(subject) ?? []) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    const found = [...unique.values()];
    memo.set(start, found);
    return found;
  };

  return {
    effective: (appId) => reachable(node("app", appId)),
    resource: (resourceId) => reachable(node("resource", resourceId)),
  };
}

export const effectiveRequirements = (db: DatabaseSync, orgId: string, appId: string) =>
  requirementGraph(db, orgId).effective(appId);

export const resourceRequirements = (db: DatabaseSync, orgId: string, resourceId: string) =>
  requirementGraph(db, orgId).resource(resourceId);
