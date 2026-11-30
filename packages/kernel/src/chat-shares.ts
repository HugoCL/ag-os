import type { DatabaseSync } from "node:sqlite";
import type { Identity } from "@ag-os/protocol";
import type { ChatStore } from "./chat-store.ts";
import { transaction } from "./migrations.ts";
import { type RecipientGrants, shareVersion } from "./recipient-grants.ts";

type SnapshotMessage = { role: "user" | "assistant"; text: string };
export type Snapshot = { title: string; messages: SnapshotMessage[] };
type Unavailable = { status: "not_found" | "private" | "empty" | "streaming" };

export class ChatShares {
  private readonly db: DatabaseSync;
  private readonly chats: ChatStore;
  readonly grants: RecipientGrants<Snapshot>;

  constructor(db: DatabaseSync, chats: ChatStore, grants: RecipientGrants<Snapshot>) {
    this.db = db;
    this.chats = chats;
    this.grants = grants;
  }

  preview(user: Identity, chatId: string): Unavailable | { status: "ready"; snapshot: Snapshot; version: string } {
    const detail = this.chats.getChat(user, chatId);
    if (!detail || !this.chats.ownsWorkspace(user, detail.chat.workspaceId)) return { status: "not_found" };
    if (detail.chat.externallySourced) return { status: "private" };
    if (detail.turns.some((turn) => turn.state === "streaming")) return { status: "streaming" };
    const messages: SnapshotMessage[] = [];
    for (const turn of detail.turns) {
      messages.push({ role: "user", text: turn.userMessage });
      if (turn.assistantMessage) messages.push({ role: "assistant", text: turn.assistantMessage });
    }
    if (messages.length === 0) return { status: "empty" };
    const snapshot = { title: detail.chat.title, messages };
    return { status: "ready", snapshot, version: shareVersion(snapshot) };
  }

  issue(user: Identity, chatId: string, email: string, version: string) {
    return transaction(this.db, () => {
      const preview = this.preview(user, chatId);
      if (preview.status !== "ready") return preview;
      if (preview.version !== version) return { status: "changed" } as const;
      return this.grants.issue(user, email, preview.snapshot);
    });
  }
}
