import type { DatabaseSync } from "node:sqlite";
import type { Identity } from "@ag-os/protocol";
import type { ChatStore } from "./chat-store.ts";
import { type Requirement, requirementRef, requirementsOf } from "./data-requirements.ts";
import { transaction } from "./migrations.ts";
import { type RecipientGrants, shareVersion } from "./recipient-grants.ts";

type SnapshotMessage = { role: "user" | "assistant"; text: string };
export type Snapshot = { title: string; messages: SnapshotMessage[] };
type Unavailable = { status: "not_found" | "empty" | "streaming" };
type Ready = { status: "ready"; snapshot: Snapshot; requirements: Requirement[]; sources: string[]; version: string };

export class ChatShares {
  private readonly db: DatabaseSync;
  private readonly chats: ChatStore;
  readonly grants: RecipientGrants<Snapshot>;

  constructor(db: DatabaseSync, chats: ChatStore, grants: RecipientGrants<Snapshot>) {
    this.db = db;
    this.chats = chats;
    this.grants = grants;
  }

  preview(user: Identity, chatId: string): Unavailable | Ready {
    const detail = this.chats.getChat(user, chatId);
    if (!detail || !this.chats.ownsWorkspace(user, detail.chat.workspaceId)) return { status: "not_found" };
    if (detail.turns.some((turn) => turn.state === "streaming")) return { status: "streaming" };
    const messages: SnapshotMessage[] = [];
    for (const turn of detail.turns) {
      messages.push({ role: "user", text: turn.userMessage });
      if (turn.assistantMessage) messages.push({ role: "assistant", text: turn.assistantMessage });
    }
    if (messages.length === 0) return { status: "empty" };
    const snapshot = { title: detail.chat.title, messages };
    const requirements = requirementsOf(this.db, user.orgId, { kind: "chat", id: chatId });
    return {
      status: "ready",
      snapshot,
      requirements,
      sources: [...new Set(requirements.map(({ label }) => label))],
      version: shareVersion({ snapshot, requirements: requirements.map(requirementRef) }),
    };
  }

  issue(user: Identity, chatId: string, email: string, version: string) {
    return transaction(this.db, () => {
      const preview = this.preview(user, chatId);
      if (preview.status !== "ready") return preview;
      if (preview.version !== version) return { status: "changed" } as const;
      return this.grants.issue(user, email, preview.snapshot, preview.requirements);
    });
  }
}
