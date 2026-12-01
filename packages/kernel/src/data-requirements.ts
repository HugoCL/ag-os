import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Identity, JsonValue, OrgId, UserId } from "@ag-os/protocol";
import { Audit } from "./audit.ts";
import { enabled, granted, key, type PolicySnapshot } from "./chat-sources.ts";
import type { FlowLink } from "./flow-spec.ts";
import { resourceType } from "./resources.ts";

export type Subject = { kind: "chat" | "app" | "resource" | "flow"; id: string };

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
  /**
   * An App's own requirements, those of every resource it holds or held a read grant to, and so on back through the
   * Apps that write them, plus those of every sourced flow that invoked it from an enabled version.
   */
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
       WHERE org_id = ? AND subject_kind IN ('app', 'resource', 'flow') ORDER BY recorded_at, rowid`,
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

  const links = db
    .prepare(
      `SELECT upstream_app_id AS upstream, downstream_app_id AS downstream FROM flow_link
       WHERE org_id = ? ORDER BY recorded_at, rowid`,
    )
    .all(orgId);
  for (const link of links) {
    // Y's effective requirements include X's, so the walk from the downstream App reaches the upstream App.
    append(edges, node("app", link.downstream as string), node("app", link.upstream as string));
  }
  const resourceLinks = db
    .prepare(
      `SELECT upstream_resource_id AS upstream, downstream_app_id AS downstream FROM flow_resource_link
     WHERE org_id = ? ORDER BY recorded_at, rowid`,
    )
    .all(orgId);
  for (const link of resourceLinks) {
    append(edges, node("app", link.downstream as string), node("resource", link.upstream as string));
  }
  const sourcedFlows = db
    .prepare(
      `SELECT flow_id AS flow, downstream_app_id AS downstream FROM flow_requirement_link
       WHERE org_id = ? ORDER BY recorded_at, rowid`,
    )
    .all(orgId);
  for (const link of sourcedFlows) {
    append(edges, node("app", link.downstream as string), node("flow", link.flow as string));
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

export type GrowthEvent =
  | { kind: "grant"; appId: string; resourceId: string; type: string; methods: readonly string[] }
  | { kind: "seed"; resourceId: string }
  | { kind: "flow-link"; links: readonly FlowLink[] }
  | { kind: "sourced-flow"; flowId: string; version: number; appIds: readonly string[] };

type GrantRow = { appId: string; resourceId: string; type: string; methods: string };

const grantRows = (db: DatabaseSync, orgId: string) =>
  db
    .prepare(
      `SELECT g.app_id AS appId, g.resource_id AS resourceId, g.methods, r.type FROM capability_grant g
       JOIN resource r ON r.org_id = g.org_id AND r.id = g.resource_id WHERE g.org_id = ?`,
    )
    .all(orgId) as GrantRow[];

const readersOf = (rows: readonly GrantRow[], resourceId: string) =>
  rows
    .filter((row) => row.resourceId === resourceId && access(row.type, JSON.parse(row.methods) as string[]).read)
    .map((row) => row.appId);

const sharedWritesOf = (rows: readonly GrantRow[], appId: string) =>
  rows
    .filter(
      (row) =>
        row.appId === appId &&
        access(row.type, JSON.parse(row.methods) as string[]).write &&
        !resourceType(row.type)?.perApp,
    )
    .map((row) => row.resourceId);

const downstreamOf = (db: DatabaseSync, orgId: string, appId: string) =>
  db
    .prepare("SELECT downstream_app_id AS id FROM flow_link WHERE org_id = ? AND upstream_app_id = ?")
    .all(orgId, appId)
    .map((row) => row.id as string);

/** The Apps whose effective requirements can grow from this event. It does not compute the requirements. */
function affectedApps(db: DatabaseSync, orgId: string, event: GrowthEvent): string[] {
  const grants = grantRows(db, orgId);
  const watched = db.prepare(
    "SELECT downstream_app_id AS id FROM flow_resource_link WHERE org_id = ? AND upstream_resource_id = ?",
  );
  const downstreamOfResource = (resourceId: string) => [
    ...readersOf(grants, resourceId),
    ...watched.all(orgId, resourceId).map((row) => row.id as string),
  ];
  const start: string[] = [];
  switch (event.kind) {
    case "grant": {
      const { read, write } = access(event.type, event.methods);
      if (read) start.push(event.appId);
      if (write && !resourceType(event.type)?.perApp) start.push(...downstreamOfResource(event.resourceId));
      break;
    }
    case "seed":
      start.push(...downstreamOfResource(event.resourceId));
      break;
    case "flow-link":
      for (const link of event.links) start.push(link.downstreamAppId);
      break;
    case "sourced-flow":
      start.push(...event.appIds);
      break;
    default: {
      const unreachable: never = event;
      return unreachable;
    }
  }
  const seen = new Set<string>();
  const queue = [...start];
  for (const appId of queue) {
    if (seen.has(appId)) continue;
    seen.add(appId);
    for (const resourceId of sharedWritesOf(grants, appId)) queue.push(...downstreamOfResource(resourceId));
    queue.push(...downstreamOf(db, orgId, appId));
  }
  return [...seen];
}

const requirementKeys = (requirements: readonly Requirement[]) => new Set(requirements.map(identity));

const endSessions = (db: DatabaseSync, orgId: string, appId: string) => {
  const sessions = db
    .prepare(
      `SELECT s.user_id AS userId, p.origin, p.app_id AS appId FROM app_session s
       JOIN app_publication p ON p.org_id = s.org_id AND p.id = s.publication_id
       WHERE s.org_id = ? AND p.app_id = ?`,
    )
    .all(orgId, appId);
  db.prepare(
    `DELETE FROM app_session WHERE org_id = ? AND publication_id IN
       (SELECT id FROM app_publication WHERE org_id = ? AND app_id = ?)`,
  ).run(orgId, orgId, appId);
  db.prepare(
    `DELETE FROM app_handoff WHERE org_id = ? AND publication_id IN
       (SELECT id FROM app_publication WHERE org_id = ? AND app_id = ?)`,
  ).run(orgId, orgId, appId);
  db.prepare(
    `DELETE FROM app_link_attempt WHERE org_id = ? AND publication_id IN
       (SELECT id FROM app_publication WHERE org_id = ? AND app_id = ?)`,
  ).run(orgId, orgId, appId);
  const audit = new Audit(db);
  for (const session of sessions) {
    audit.append(
      orgId as OrgId,
      "app_session.end",
      session.appId as string,
      { origin: session.origin as string, reason: "requirements" } as JsonValue,
      session.userId as UserId,
    );
  }
};

/**
 * Handles one growth event. The caller mutates inside `mutate`. This finds the Apps that can be affected, reads one
 * requirement-graph snapshot before the mutation and one after, and bumps the requirement version of each App whose
 * set grew. It ends those Apps' sessions. It does not compute a requirement set of its own and it does not know about
 * live views.
 */
export function applyGrowth(
  db: DatabaseSync,
  orgId: string,
  event: GrowthEvent,
  mutate: () => void,
): readonly string[] {
  const apps = affectedApps(db, orgId, event);
  const beforeGraph = requirementGraph(db, orgId);
  const before = new Map(apps.map((appId) => [appId, requirementKeys(beforeGraph.effective(appId))]));
  mutate();
  const afterGraph = requirementGraph(db, orgId);
  const bumped: string[] = [];
  for (const appId of apps) {
    const after = requirementKeys(afterGraph.effective(appId));
    const prior = before.get(appId) ?? new Set<string>();
    if ([...after].every((key) => prior.has(key))) continue;
    db.prepare("UPDATE app SET requirement_version = requirement_version + 1 WHERE org_id = ? AND id = ?").run(
      orgId,
      appId,
    );
    endSessions(db, orgId, appId);
    bumped.push(appId);
  }
  return bumped;
}

/**
 * The growth event of a sourced flow: enabling one of its versions links the flow to each App that version invokes, so
 * the requirements copied onto the flow reach those Apps. It runs inside the enable's transaction. A flow without
 * requirements links nothing. A link is never removed, so a later version or a deleted chat does not drop them.
 */
export function linkSourcedFlow(
  db: DatabaseSync,
  orgId: string,
  flowId: string,
  version: number,
  appIds: readonly string[],
  now: number,
): readonly string[] {
  if (appIds.length === 0 || requirementsOf(db, orgId, { kind: "flow", id: flowId }).length === 0) return [];
  const unique = [...new Set(appIds)];
  return applyGrowth(db, orgId, { kind: "sourced-flow", flowId, version, appIds: unique }, () => {
    const insert = db.prepare(
      `INSERT INTO flow_requirement_link (org_id, flow_id, downstream_app_id, version, recorded_at)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
    );
    for (const appId of unique) insert.run(orgId, flowId, appId, version, now);
  });
}
