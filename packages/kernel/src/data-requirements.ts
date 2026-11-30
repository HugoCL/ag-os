import { createHash } from "node:crypto";
import type { DatabaseSync, StatementSync } from "node:sqlite";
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

const statements = new WeakMap<DatabaseSync, Map<string, StatementSync>>();

/** The graph walk runs these queries once per App and per resource it reaches, so each is prepared once per database. */
function prepared(db: DatabaseSync, sql: string): StatementSync {
  const byText = statements.get(db) ?? new Map<string, StatementSync>();
  statements.set(db, byText);
  const known = byText.get(sql);
  if (known) return known;
  const statement = db.prepare(sql);
  byText.set(sql, statement);
  return statement;
}

export function requirementsOf(db: DatabaseSync, orgId: string, subject: Subject) {
  return prepared(
    db,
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

type Edge = { subject: Subject; access: Access };

/**
 * An App reaches the resources it holds or held a grant to. A resource reaches the Apps that hold or held one. Revoked grants count.
 * A per-App resource reaches no App, because each App holds its own copy of the data. An App still reaches the resource's own rows.
 */
function grantEdges(db: DatabaseSync, orgId: string, from: Subject): Edge[] {
  const byApp = from.kind === "app";
  const rows = prepared(
    db,
    `SELECT g.app_id AS appId, g.resource_id AS resourceId, g.methods, r.type FROM capability_grant g
       JOIN resource r ON r.org_id = g.org_id AND r.id = g.resource_id
       WHERE g.org_id = ? AND ${byApp ? "g.app_id" : "g.resource_id"} = ?`,
  ).all(orgId, from.id);
  return rows
    .filter((row) => byApp || !resourceType(row.type as string)?.perApp)
    .map((row) => ({
      subject: byApp ? { kind: "resource", id: row.resourceId as string } : { kind: "app", id: row.appId as string },
      access: access(row.type as string, JSON.parse(row.methods as string) as string[]),
    }));
}

/**
 * Own rows first, then everything reachable by reading from a resource and by writing into one.
 * Data that an App copied into a resource carries the App's requirements, so a reader of the resource inherits them.
 */
function reachable(db: DatabaseSync, orgId: string, start: Subject): Requirement[] {
  const unique = new Map<string, Requirement>();
  const visited = new Set<string>();
  const queue = [start];
  for (let subject = queue.shift(); subject; subject = queue.shift()) {
    const visit = JSON.stringify([subject.kind, subject.id]);
    if (visited.has(visit)) continue;
    visited.add(visit);
    for (const requirement of requirementsOf(db, orgId, subject)) {
      if (!unique.has(identity(requirement))) unique.set(identity(requirement), requirement);
    }
    for (const edge of grantEdges(db, orgId, subject)) {
      if (edge.access[subject.kind === "app" ? "read" : "write"]) queue.push(edge.subject);
    }
  }
  return [...unique.values()];
}

/** An App's own requirements, those of every resource it holds or held a read grant to, and so on back through the Apps that write them. */
export const effectiveRequirements = (db: DatabaseSync, orgId: string, appId: string) =>
  reachable(db, orgId, { kind: "app", id: appId });

/** A resource's own requirements plus the effective requirements of every App that holds or held a write grant to it. */
export const resourceRequirements = (db: DatabaseSync, orgId: string, resourceId: string) =>
  reachable(db, orgId, { kind: "resource", id: resourceId });
