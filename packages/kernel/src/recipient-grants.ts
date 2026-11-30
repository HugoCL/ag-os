import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { domainToASCII } from "node:url";
import type { Identity } from "@ag-os/protocol";
import type { Audit } from "./audit.ts";
import type { PolicySnapshot } from "./chat-sources.ts";
import {
  parseRequirements,
  type Requirement,
  recipientOf,
  requirementRef,
  verifyRequirements,
} from "./data-requirements.ts";
import { transaction } from "./migrations.ts";

export const sharedPagePath = /^\/shell\/shared-(chats|blueprints)\/[0-9a-f-]{36}$/u;

export function shareVersion(payload: object): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function canonicalDomain(domain: string): string {
  return /[%/\\?#\s\p{Cc}]/u.test(domain) ? "" : domainToASCII(domain).toLowerCase();
}

const invalidRequirementsRef = createHash("sha256").update("invalid recipient grant requirements").digest("hex");

type Read<Payload> = { status: "ready"; payload: Payload } | { status: "not_found" | "denied" };

export class RecipientGrants<Payload extends { title: string }> {
  private readonly db: DatabaseSync;
  private readonly audit: Audit;
  private readonly kind: "chat_share" | "blueprint_share";
  private readonly policy: () => PolicySnapshot;

  constructor(db: DatabaseSync, audit: Audit, kind: "chat_share" | "blueprint_share", policy: () => PolicySnapshot) {
    this.db = db;
    this.audit = audit;
    this.kind = kind;
    this.policy = policy;
  }

  private refuses(
    recipient: Pick<Identity, "orgId" | "id">,
    requirements: readonly Requirement[] | undefined,
    subjectId: string,
    actor: Identity["id"],
  ) {
    let reference = invalidRequirementsRef;
    if (requirements) {
      if (requirements.length === 0) return false;
      const snapshot = this.policy();
      const reader = recipientOf(this.db, recipient);
      const failing = requirements.find((requirement) => !verifyRequirements(reader, [requirement], snapshot));
      if (!failing) return false;
      reference = requirementRef(failing);
    }
    this.audit.append(recipient.orgId, `${this.kind}.refused`, subjectId, { requirement: reference }, actor);
    return true;
  }

  issue(user: Identity, email: string, payload: Payload, requirements: readonly Requirement[]) {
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
    const reader = { orgId: user.orgId, id: recipient.id as Identity["id"] };
    if (this.refuses(reader, requirements, recipient.id, user.id)) return { status: "recipient_cannot_read" } as const;
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO recipient_grant
           (org_id, id, kind, owner_id, recipient_id, recipient_email, payload, requirements, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        user.orgId,
        id,
        this.kind,
        user.id,
        recipient.id,
        recipient.email,
        JSON.stringify(payload),
        JSON.stringify(requirements),
        Date.now(),
      );
    this.audit.append(user.orgId, `${this.kind}.create`, id, null, user.id);
    return { status: "issued", id } as const;
  }

  /** The only way to a payload. It checks the requirement set frozen at issue against the policy read now. */
  read(user: Identity, id: string): Read<Payload> {
    const row = this.db
      .prepare(
        `SELECT payload, requirements FROM recipient_grant
         WHERE org_id = ? AND id = ? AND kind = ? AND recipient_id = ? AND revoked_at IS NULL`,
      )
      .get(user.orgId, id, this.kind, user.id);
    if (!row) return { status: "not_found" };
    if (this.refuses(user, parseRequirements(row.requirements), id, user.id)) return { status: "denied" };
    return { status: "ready", payload: JSON.parse(row.payload as string) };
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
