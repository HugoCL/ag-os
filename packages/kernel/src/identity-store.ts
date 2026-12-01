import { randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ApiToken, AuditEvent, AuditKind, Identity, JsonValue, OrgId, UserId } from "@ag-os/protocol";
import { API_TOKEN, StoreInputError, sha256 } from "@ag-os/protocol";
import { transaction } from "./migrations.ts";

export type Scope = OrgId | Identity;

export function scopeOf(scope: Scope) {
  return typeof scope === "string" ? { org: scope, actor: null } : { org: scope.orgId, actor: scope.id };
}

const secret = () => randomBytes(32).toString("base64url");
const tokenInfo = (row: Record<string, unknown>): ApiToken => ({
  id: row.id as string,
  name: row.name as string,
  expiresAt: new Date(row.expires as number).toISOString(),
});

type Audit = (
  org: OrgId,
  kind: AuditKind,
  subject: string,
  detail: JsonValue | null,
  actor: AuditEvent["actorId"],
) => void;

export class IdentityStore {
  #db: DatabaseSync;
  #audit: Audit;

  constructor(db: DatabaseSync, audit: Audit) {
    this.#db = db;
    this.#audit = audit;
  }

  signIn(org: OrgId, issuer: string, subject: string, email: string, role: Identity["role"], expires: number) {
    return transaction(this.#db, () => {
      const user = this.#db
        .prepare(`INSERT INTO user (org_id, id, issuer, subject, email, role) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (org_id, issuer, subject) DO UPDATE SET email = excluded.email,
        role = CASE WHEN user.role_managed = 0 THEN excluded.role ELSE user.role END RETURNING id`)
        .get(org, randomUUID(), issuer, subject, email, role)?.id as UserId;
      const value = secret();
      this.#db.prepare("DELETE FROM session WHERE org_id = ? AND expires <= ?").run(org, Date.now());
      this.#db
        .prepare("INSERT INTO session (org_id, hash, user_id, expires) VALUES (?, ?, ?, ?)")
        .run(org, sha256(value), user, expires);
      this.#audit(org, "auth.sign_in", user, null, user);
      return value;
    });
  }

  reconcileAdminSeeds(org: OrgId, issuer: string, admins: ReadonlySet<string>) {
    transaction(this.#db, () => {
      const rows = this.#db
        .prepare("SELECT id, email FROM user WHERE org_id = ? AND issuer = ? AND role = 'admin' AND role_managed = 0")
        .all(org, issuer);
      const demote = this.#db.prepare("UPDATE user SET role = 'member' WHERE org_id = ? AND id = ?");
      for (const row of rows) {
        if (admins.has((row.email as string).toLowerCase())) continue;
        demote.run(org, row.id as string);
        this.#audit(org, "admin.role", row.id as string, { role: "member", source: "environment" }, undefined);
      }
    });
  }

  listUsers(orgId: OrgId): Identity[] {
    return this.#db
      .prepare("SELECT id, org_id AS orgId, email, role FROM user WHERE org_id = ? ORDER BY id")
      .all(orgId)
      .map((row) => ({ ...row }) as Identity);
  }

  setRole(admin: Identity, id: unknown, role: unknown): Identity {
    if (typeof id !== "string" || (role !== "member" && role !== "admin")) {
      throw new StoreInputError("Usuario o rol no válido.");
    }
    return transaction(this.#db, () => {
      const current = this.#db
        .prepare("SELECT role, issuer FROM user WHERE org_id = ? AND id = ?")
        .get(admin.orgId, id);
      if (!current) throw new StoreInputError("Usuario no disponible.");
      if (
        current.role === "admin" &&
        role === "member" &&
        !this.#db
          .prepare("SELECT 1 FROM user WHERE org_id = ? AND issuer = ? AND role = 'admin' AND id <> ? LIMIT 1")
          .get(admin.orgId, current.issuer as string, id)
      ) {
        throw new StoreInputError("No se puede quitar el rol del último administrador.");
      }
      const row = this.#db
        .prepare(
          "UPDATE user SET role = ?, role_managed = 1 WHERE org_id = ? AND id = ? RETURNING id, org_id AS orgId, email, role",
        )
        .get(role, admin.orgId, id);
      this.#audit(admin.orgId, "admin.role", id, { role }, admin.id);
      return { ...row } as Identity;
    });
  }

  refuse(org: OrgId, issuer: string, subject: string | undefined, attempt: string) {
    transaction(this.#db, () => {
      const user =
        subject === undefined
          ? undefined
          : (this.#db
              .prepare("SELECT id FROM user WHERE org_id = ? AND issuer = ? AND subject = ?")
              .get(org, issuer, subject)?.id as UserId | undefined);
      const actor = user ?? "anonymous";
      const recorded = this.#db
        .prepare(
          "SELECT 1 FROM audit_event WHERE org_id = ? AND subject_id = ? AND actor_id = ? AND kind = 'auth.refused'",
        )
        .get(org, attempt, actor);
      if (!recorded) this.#audit(org, "auth.refused", attempt, null, actor);
    });
  }

  authenticate(org: OrgId, issuer: string, kind: "session" | "api_token", value: string): Identity | undefined {
    if (!API_TOKEN.test(value)) return undefined;
    const row = this.#db
      .prepare(`SELECT u.id, u.org_id AS orgId, u.email, u.role FROM ${kind} c
      JOIN user u ON u.org_id = c.org_id AND u.id = c.user_id
      WHERE c.org_id = ? AND u.issuer = ? AND c.hash = ? AND c.expires > ?`)
      .get(org, issuer, sha256(value), Date.now());
    return row && ({ ...row } as Identity);
  }

  /** When a session ends, in milliseconds since the epoch, or nothing for a session that is not active. */
  sessionExpires(org: OrgId, value: string): number | undefined {
    if (!API_TOKEN.test(value)) return undefined;
    const row = this.#db
      .prepare("SELECT expires FROM session WHERE org_id = ? AND hash = ? AND expires > ?")
      .get(org, sha256(value), Date.now());
    return row === undefined ? undefined : Number(row.expires);
  }

  signOut(identity: Identity, value: string) {
    const { orgId, id } = identity;
    transaction(this.#db, () => {
      const result = this.#db
        .prepare("DELETE FROM session WHERE org_id = ? AND user_id = ? AND hash = ?")
        .run(orgId, id, sha256(value));
      if (result.changes) this.#audit(orgId, "auth.sign_out", id, null, id);
    });
  }

  createToken(identity: Identity, name: unknown, lifetime: unknown) {
    if (typeof name !== "string" || !name.trim() || name.length > 128 || !name.isWellFormed() || /\p{Cc}/u.test(name)) {
      throw new StoreInputError("Nombre de token no válido.");
    }
    if (typeof lifetime !== "number" || !Number.isInteger(lifetime) || lifetime < 1 || lifetime > 90 * 86_400) {
      throw new StoreInputError("La vigencia del token debe estar entre un segundo y 90 días.");
    }
    const { orgId, id: user } = identity;
    const id = randomUUID();
    const expires = Date.now() + lifetime * 1000;
    const token = secret();
    return transaction(this.#db, () => {
      this.#db
        .prepare("INSERT INTO api_token (org_id, hash, id, user_id, name, expires) VALUES (?, ?, ?, ?, ?, ?)")
        .run(orgId, sha256(token), id, user, name, expires);
      this.#audit(orgId, "api_token.create", id, { name }, user);
      return { ...tokenInfo({ id, name, expires }), token };
    });
  }

  listTokens(identity: Identity) {
    return this.#db
      .prepare("SELECT id, name, expires FROM api_token WHERE org_id = ? AND user_id = ? ORDER BY id")
      .all(identity.orgId, identity.id)
      .map(tokenInfo);
  }

  revokeToken(identity: Identity, id: unknown) {
    if (typeof id !== "string") throw new StoreInputError("Token no disponible.");
    return transaction(this.#db, () => {
      const row = this.#db
        .prepare("DELETE FROM api_token WHERE org_id = ? AND user_id = ? AND id = ? RETURNING id, name, expires")
        .get(identity.orgId, identity.id, id);
      if (!row) throw new StoreInputError("Token no disponible.");
      this.#audit(identity.orgId, "api_token.revoke", id, { name: row.name as string }, identity.id);
      return tokenInfo(row);
    });
  }
}
