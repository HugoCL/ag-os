import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { domainToASCII } from "node:url";
import type { Identity } from "@ag-os/protocol";
import type { Audit } from "./audit.ts";
import { transaction } from "./migrations.ts";

export const sharedPagePath = /^\/shell\/shared-(chats|blueprints)\/[0-9a-f-]{36}$/u;

export function shareVersion(payload: object): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function canonicalDomain(domain: string): string {
  return /[%/\\?#\s\p{Cc}]/u.test(domain) ? "" : domainToASCII(domain).toLowerCase();
}

export class RecipientGrants<Payload extends { title: string }> {
  private readonly db: DatabaseSync;
  private readonly audit: Audit;
  private readonly kind: "chat_share" | "blueprint_share";

  constructor(db: DatabaseSync, audit: Audit, kind: "chat_share" | "blueprint_share") {
    this.db = db;
    this.audit = audit;
    this.kind = kind;
  }

  issue(user: Identity, email: string, payload: Payload) {
    const separator = email.lastIndexOf("@");
    if (separator <= 0 || separator === email.length - 1) return { status: "recipient_unavailable" } as const;
    const local = email.slice(0, separator + 1);
    const domain = canonicalDomain(email.slice(separator + 1));
    if (!domain) return { status: "recipient_unavailable" } as const;
    const recipients = this.db
      .prepare("SELECT id, email FROM user WHERE org_id = ? AND substr(email, 1, length(?)) = ?")
      .all(user.orgId, local, local)
      .filter((row) => typeof row.email === "string" && canonicalDomain(row.email.slice(separator + 1)) === domain);
    const recipient = recipients[0];
    if (
      recipients.length !== 1 ||
      typeof recipient?.id !== "string" ||
      typeof recipient.email !== "string" ||
      recipient.id === user.id
    ) {
      return { status: "recipient_unavailable" } as const;
    }
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO recipient_grant (org_id, id, kind, owner_id, recipient_id, recipient_email, payload, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(user.orgId, id, this.kind, user.id, recipient.id, recipient.email, JSON.stringify(payload), Date.now());
    this.audit.append(user.orgId, `${this.kind}.create`, id, null, user.id);
    return { status: "issued", id } as const;
  }

  read(user: Identity, id: string): Payload | undefined {
    const row = this.db
      .prepare(
        `SELECT payload FROM recipient_grant
         WHERE org_id = ? AND id = ? AND kind = ? AND recipient_id = ? AND revoked_at IS NULL`,
      )
      .get(user.orgId, id, this.kind, user.id);
    return row ? JSON.parse(row.payload as string) : undefined;
  }

  list(user: Identity) {
    return this.db
      .prepare(
        `SELECT id, json_extract(payload, '$.title') AS title, recipient_email AS recipientEmail,
                created_at AS createdAt, revoked_at AS revokedAt
         FROM recipient_grant WHERE org_id = ? AND kind = ? AND owner_id = ? ORDER BY created_at DESC, id DESC`,
      )
      .all(user.orgId, this.kind, user.id);
  }

  revoke(user: Identity, id: string): boolean {
    return transaction(this.db, () => {
      const revoked = this.db
        .prepare(
          `UPDATE recipient_grant SET revoked_at = ?
           WHERE org_id = ? AND id = ? AND kind = ? AND owner_id = ? AND revoked_at IS NULL`,
        )
        .run(Date.now(), user.orgId, id, this.kind, user.id);
      if (revoked.changes === 0) return false;
      this.audit.append(user.orgId, `${this.kind}.revoke`, id, null, user.id);
      return true;
    });
  }
}
