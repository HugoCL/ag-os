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

/** A method that is not a write counts as a read, and so does one the registry no longer knows. */
function mayRead(type: string, methods: readonly string[]) {
  const known = resourceType(type)?.methods;
  return methods.some((name) => {
    const method = known && Object.hasOwn(known, name) ? known[name] : undefined;
    return !method?.write;
  });
}

/** An App's own requirements plus those of every resource it holds or held a grant to with a read method. Revoked grants count. */
export function effectiveRequirements(db: DatabaseSync, orgId: string, appId: string): Requirement[] {
  const unique = new Map<string, Requirement>();
  const add = (requirement: Requirement) => {
    if (!unique.has(identity(requirement))) unique.set(identity(requirement), requirement);
  };
  for (const requirement of requirementsOf(db, orgId, { kind: "app", id: appId })) add(requirement);
  const grants = db
    .prepare(
      `SELECT g.resource_id AS resourceId, g.methods, r.type FROM capability_grant g
       JOIN resource r ON r.org_id = g.org_id AND r.id = g.resource_id
       WHERE g.org_id = ? AND g.app_id = ?`,
    )
    .all(orgId, appId);
  const resources = new Set(
    grants
      .filter((grant) => mayRead(grant.type as string, JSON.parse(grant.methods as string) as string[]))
      .map((grant) => grant.resourceId as string),
  );
  for (const id of resources) {
    for (const requirement of requirementsOf(db, orgId, { kind: "resource", id })) add(requirement);
  }
  return [...unique.values()];
}
