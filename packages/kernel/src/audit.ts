import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { AuditCheckpoint, AuditEvent, AuditKind, JsonValue, OrgId } from "@ag-os/protocol";
import { StoreInputError, sha256 } from "@ag-os/protocol";
import type { ChangeSet } from "./change-sets.ts";

const fields = `org_id AS orgId, sequence, at, kind, subject_id AS subjectId, actor_id AS actorId,
  detail, previous_hash AS previousHash, hash`;
const hashOf = (event: Omit<AuditEvent, "hash">) => sha256(JSON.stringify(event));
const badEvent = (sequence: number) => new StoreInputError(`Evento de auditoría no válido: ${sequence}.`);

function record(row: Record<string, SQLOutputValue>): AuditEvent {
  return {
    orgId: row.orgId as OrgId,
    sequence: row.sequence as number,
    at: row.at as string,
    kind: row.kind as AuditKind,
    subjectId: row.subjectId as string,
    ...(row.actorId !== null && { actorId: row.actorId as NonNullable<AuditEvent["actorId"]> }),
    ...(row.detail !== null && { detail: JSON.parse(row.detail as string) as JsonValue }),
    previousHash: row.previousHash as string | null,
    hash: row.hash as string,
  };
}

function time(value: string) {
  const ms = Date.parse(value);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(ms)) {
    throw new StoreInputError("La fecha de auditoría debe incluir hora y zona horaria.");
  }
  return new Date(ms).toISOString();
}

export class Audit {
  #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  #anchor(org: OrgId) {
    return this.#db.prepare("SELECT sequence, hash FROM audit_anchor WHERE org_id = ?").get(org) as
      | AuditCheckpoint
      | undefined;
  }

  checkpoint(org: OrgId) {
    const tail = this.#db
      .prepare("SELECT sequence, hash FROM audit_event WHERE org_id = ? ORDER BY sequence DESC LIMIT 1")
      .get(org) as AuditCheckpoint | undefined;
    return tail ? { ...tail } : null;
  }

  prunedThrough(org: OrgId): number {
    return this.#anchor(org)?.sequence ?? 0;
  }

  head(org: OrgId): number {
    return this.checkpoint(org)?.sequence ?? this.prunedThrough(org);
  }

  *dataWrites(org: OrgId, after: number, through: number): Iterable<ChangeSet> {
    const rows = this.#db
      .prepare(
        `SELECT detail -> '$.writeSet' AS writeSet FROM audit_event
       WHERE org_id = ? AND sequence > ? AND sequence <= ?
         AND kind = 'capability.call' AND detail -> '$.writeSet' IS NOT NULL
         AND detail ->> '$.lifecycle' IS NOT 1
         AND detail ->> '$.actor.kind' IS 'person'`,
      )
      .iterate(org, after, through);
    for (const { writeSet } of rows) {
      yield JSON.parse(writeSet as string) as ChangeSet;
    }
  }

  append(
    orgId: OrgId,
    kind: AuditKind,
    subjectId: string,
    detail: JsonValue | null = null,
    actorId?: AuditEvent["actorId"],
  ) {
    const prior = this.checkpoint(orgId) ?? this.#anchor(orgId);
    const sequence = (prior?.sequence ?? 0) + 1;
    const at = new Date().toISOString();
    const previousHash = prior?.hash ?? null;
    const hash = hashOf({
      orgId,
      sequence,
      at,
      kind,
      subjectId,
      ...(actorId && { actorId }),
      ...(detail !== null && { detail }),
      previousHash,
    });
    this.#db
      .prepare(`INSERT INTO audit_event (org_id, sequence, at, kind, subject_id, actor_id, detail, previous_hash, hash)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        orgId,
        sequence,
        at,
        kind,
        subjectId,
        actorId ?? null,
        detail === null ? null : JSON.stringify(detail),
        previousHash,
        hash,
      );
    return sequence;
  }

  list(org: OrgId, filter: unknown = {}) {
    if (filter === null || typeof filter !== "object" || Array.isArray(filter)) {
      throw new StoreInputError("Filtro de auditoría no válido.");
    }
    const conditions = ["org_id = ?"];
    const values: string[] = [org];
    for (const [key, value] of Object.entries(filter)) {
      if (typeof value !== "string" || !value || value.length > 256) {
        throw new StoreInputError("Filtro de auditoría no válido.");
      }
      switch (key) {
        case "actor":
          conditions.push("actor_id = ?");
          values.push(value);
          break;
        case "kind":
          conditions.push("kind = ?");
          values.push(value);
          break;
        case "since":
          conditions.push("at >= ?");
          values.push(time(value));
          break;
        case "until":
          conditions.push("at <= ?");
          values.push(time(value));
          break;
        default:
          throw new StoreInputError("Filtro de auditoría no válido.");
      }
    }
    return this.#db
      .prepare(`SELECT ${fields} FROM audit_event WHERE ${conditions.join(" AND ")} ORDER BY sequence`)
      .all(...values)
      .map(record);
  }

  verify(org: OrgId, input?: unknown) {
    let checkpoint: AuditCheckpoint | undefined;
    if (input !== undefined) {
      const { sequence, hash } = (input ?? {}) as Partial<AuditCheckpoint>;
      if (
        typeof sequence !== "number" ||
        !Number.isSafeInteger(sequence) ||
        sequence < 1 ||
        typeof hash !== "string" ||
        !/^[0-9a-f]{64}$/.test(hash)
      ) {
        throw new StoreInputError("Punto de control de auditoría no válido.");
      }
      checkpoint = { sequence, hash };
    }
    return this.#verify(org, checkpoint);
  }

  #verify(org: OrgId, checkpoint?: AuditCheckpoint, through?: number) {
    const anchor = this.#anchor(org);
    let sequence = (anchor?.sequence ?? 0) + 1;
    let previous = anchor?.hash ?? null;
    let verified = 0;
    let matched = false;
    const rows =
      through === undefined
        ? this.#db.prepare(`SELECT ${fields} FROM audit_event WHERE org_id = ? ORDER BY sequence`).iterate(org)
        : this.#db
            .prepare(`SELECT ${fields} FROM audit_event WHERE org_id = ? AND sequence <= ? ORDER BY sequence`)
            .iterate(org, through);
    for (const row of rows) {
      if (row.sequence !== sequence) throw badEvent(row.sequence as number);
      let hash: string;
      let computed: string;
      try {
        const { hash: stored, ...body } = record(row);
        hash = stored;
        computed = hashOf(body);
      } catch {
        throw badEvent(sequence);
      }
      if (row.previousHash !== previous || hash !== computed) throw badEvent(sequence);
      if (checkpoint?.sequence === sequence) {
        if (checkpoint.hash !== hash) throw badEvent(sequence);
        matched = true;
      }
      verified++;
      sequence++;
      previous = hash;
    }
    if (checkpoint && !matched)
      throw new StoreInputError(`No se encontró el evento de auditoría ${checkpoint.sequence} del punto de control.`);
    return { verified };
  }

  prune(org: OrgId, cutoff: string, actor?: AuditEvent["actorId"]) {
    const firstRetained = this.#db
      .prepare("SELECT sequence FROM audit_event WHERE org_id = ? AND at >= ? ORDER BY sequence LIMIT 1")
      .get(org, cutoff);
    const last = firstRetained
      ? (this.#db
          .prepare(
            "SELECT sequence, hash FROM audit_event WHERE org_id = ? AND sequence < ? ORDER BY sequence DESC LIMIT 1",
          )
          .get(org, firstRetained.sequence as number) as AuditCheckpoint | undefined)
      : this.checkpoint(org);
    if (!last) return { removed: 0 };
    this.#verify(org, last, last.sequence);
    this.#db
      .prepare(`INSERT INTO audit_anchor (org_id, sequence, hash) VALUES (?, ?, ?)
      ON CONFLICT (org_id) DO UPDATE SET sequence = excluded.sequence, hash = excluded.hash`)
      .run(org, last.sequence, last.hash);
    const removed = Number(
      this.#db.prepare("DELETE FROM audit_event WHERE org_id = ? AND sequence <= ?").run(org, last.sequence).changes,
    );
    this.append(org, "admin.audit_prune", org, { ...last, removed }, actor);
    return { removed };
  }
}
