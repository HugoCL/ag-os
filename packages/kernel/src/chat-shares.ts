import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { domainToASCII } from "node:url";
import type { Identity } from "@ag-os/protocol";
import type { Audit } from "./audit.ts";
import type { ChatStore } from "./chat-store.ts";
import { transaction } from "./migrations.ts";

type SnapshotMessage = { role: "user" | "assistant"; text: string };
type Snapshot = { title: string; messages: SnapshotMessage[] };
type Unavailable = { status: "not_found" | "private" | "empty" | "streaming" };

export const sharedChatPath = /^\/shell\/shared-chats\/[0-9a-f-]{36}$/u;

function canonicalDomain(domain: string): string {
  return /[%/\\?#\s\p{Cc}]/u.test(domain) ? "" : domainToASCII(domain).toLowerCase();
}

export class ChatShares {
  #db: DatabaseSync;
  #chats: ChatStore;
  #audit: Audit;

  constructor(db: DatabaseSync, chats: ChatStore, audit: Audit) {
    this.#db = db;
    this.#chats = chats;
    this.#audit = audit;
  }

  preview(user: Identity, chatId: string): Unavailable | { status: "ready"; snapshot: Snapshot; version: string } {
    const detail = this.#chats.getChat(user, chatId);
    if (!detail || !this.#chats.ownsWorkspace(user, detail.chat.workspaceId)) return { status: "not_found" };
    if (detail.chat.externallySourced) return { status: "private" };
    if (detail.turns.some((turn) => turn.state === "streaming")) return { status: "streaming" };
    const messages: SnapshotMessage[] = [];
    for (const turn of detail.turns) {
      messages.push({ role: "user", text: turn.userMessage });
      if (turn.assistantMessage) messages.push({ role: "assistant", text: turn.assistantMessage });
    }
    if (messages.length === 0) return { status: "empty" };
    const snapshot = { title: detail.chat.title, messages };
    return { status: "ready", snapshot, version: createHash("sha256").update(JSON.stringify(snapshot)).digest("hex") };
  }

  issue(user: Identity, chatId: string, email: string, version: string) {
    return transaction(this.#db, () => {
      const preview = this.preview(user, chatId);
      if (preview.status !== "ready") return preview;
      if (preview.version !== version) return { status: "changed" } as const;
      const separator = email.lastIndexOf("@");
      if (separator <= 0 || separator === email.length - 1) return { status: "recipient_unavailable" } as const;
      const local = email.slice(0, separator + 1);
      const domain = canonicalDomain(email.slice(separator + 1));
      if (!domain) return { status: "recipient_unavailable" } as const;
      const recipients = this.#db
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
      const snapshot = preview.snapshot;
      this.#db
        .prepare(
          `INSERT INTO chat_share (org_id, id, owner_id, recipient_id, recipient_email, title, messages, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          user.orgId,
          id,
          user.id,
          recipient.id,
          recipient.email,
          snapshot.title,
          JSON.stringify(snapshot.messages),
          Date.now(),
        );
      this.#audit.append(user.orgId, "chat_share.create", id, null, user.id);
      return { status: "issued", id } as const;
    });
  }

  read(user: Identity, id: string): Snapshot | undefined {
    const row = this.#db
      .prepare(
        "SELECT title, messages FROM chat_share WHERE org_id = ? AND id = ? AND recipient_id = ? AND revoked_at IS NULL",
      )
      .get(user.orgId, id, user.id);
    return row ? { title: row.title as string, messages: JSON.parse(row.messages as string) } : undefined;
  }

  list(user: Identity) {
    return this.#db
      .prepare(
        `SELECT id, title, recipient_email AS recipientEmail, created_at AS createdAt, revoked_at AS revokedAt
         FROM chat_share WHERE org_id = ? AND owner_id = ? ORDER BY created_at DESC, id DESC`,
      )
      .all(user.orgId, user.id);
  }

  revoke(user: Identity, id: string): boolean {
    return transaction(this.#db, () => {
      const revoked = this.#db
        .prepare(
          "UPDATE chat_share SET revoked_at = ? WHERE org_id = ? AND id = ? AND owner_id = ? AND revoked_at IS NULL",
        )
        .run(Date.now(), user.orgId, id, user.id);
      if (revoked.changes === 0) return false;
      this.#audit.append(user.orgId, "chat_share.revoke", id, null, user.id);
      return true;
    });
  }
}
