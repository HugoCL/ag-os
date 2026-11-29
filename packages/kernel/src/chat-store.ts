import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Identity, OrgId, UserId, Workspace, WorkspaceId } from "@ag-os/protocol";
import { transaction } from "./migrations.ts";

export type TurnState = "streaming" | "completed" | "cancelled" | "failed" | "interrupted";
export type TerminalTurnState = Exclude<TurnState, "streaming">;

export type ChatSummary = {
  id: string;
  orgId: OrgId;
  workspaceId: WorkspaceId;
  ownerId: UserId;
  title: string;
  createdAt: number;
  updatedAt: number;
};

export type ChatTurn = {
  id: string;
  chatId: string;
  sequence: number;
  requestId: string;
  state: TurnState;
  userMessage: string;
  assistantMessage: string | null;
  createdAt: number;
  updatedAt: number;
};

export type ChatDetail = {
  chat: ChatSummary;
  turns: ChatTurn[];
};

export type ModelHistoryMessage = {
  role: "user" | "assistant";
  content: string;
};

export type BeginTurnResult =
  | { status: "started"; chat: ChatSummary; turn: ChatTurn; history: ModelHistoryMessage[] }
  | { status: "duplicate"; turn: ChatTurn }
  | { status: "in_flight" }
  | { status: "not_found" };

export const DEFAULT_CHAT_TITLE = "Nuevo chat";
const DEFAULT_WORKSPACE_NAME = "Personal";
const MAX_TITLE_LENGTH = 120;
const AUTO_TITLE_LENGTH = 80;
const MAX_HISTORY_CHARS = 32_000;

function toSummary(row: Record<string, unknown>): ChatSummary {
  return {
    id: row.id as string,
    orgId: row.orgId as OrgId,
    workspaceId: row.workspaceId as WorkspaceId,
    ownerId: row.ownerId as UserId,
    title: row.title as string,
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
  };
}

function toTurn(row: Record<string, unknown>): ChatTurn {
  return {
    id: row.id as string,
    chatId: row.chatId as string,
    sequence: Number(row.sequence),
    requestId: row.requestId as string,
    state: row.state as TurnState,
    userMessage: row.userMessage as string,
    assistantMessage: (row.assistantMessage as string | null) ?? null,
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
  };
}

export function normalizeTitle(value: string): string | undefined {
  const trimmed = value.replace(/\s+/g, " ").trim();
  if (!trimmed || trimmed.length > MAX_TITLE_LENGTH || !trimmed.isWellFormed() || /\p{Cc}/u.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function autoTitle(prompt: string): string {
  const clean = prompt.replace(/\s+/g, " ").trim();
  return clean.length <= AUTO_TITLE_LENGTH ? clean : `${clean.slice(0, AUTO_TITLE_LENGTH - 1).trimEnd()}…`;
}

const CHAT_SELECT = `id, org_id AS orgId, workspace_id AS workspaceId, owner_id AS ownerId, title, created_at AS createdAt, updated_at AS updatedAt`;
const TURN_SELECT = `id, chat_id AS chatId, sequence, request_id AS requestId, state, user_message AS userMessage, assistant_message AS assistantMessage, created_at AS createdAt, updated_at AS updatedAt`;

export class ChatStore {
  #db: DatabaseSync;
  #createWorkspace: (user: Identity, name: string) => Workspace;

  constructor(db: DatabaseSync, createWorkspace: (user: Identity, name: string) => Workspace) {
    this.#db = db;
    this.#createWorkspace = createWorkspace;
  }

  #ownedWorkspace(user: Identity, workspaceId: string): boolean {
    return (
      this.#db
        .prepare("SELECT 1 FROM workspace WHERE org_id = ? AND id = ? AND owner_id = ?")
        .get(user.orgId, workspaceId, user.id) !== undefined
    );
  }

  #firstWorkspace(user: Identity): Workspace | undefined {
    const row = this.#db
      .prepare("SELECT id, name FROM workspace WHERE org_id = ? AND owner_id = ? ORDER BY id LIMIT 1")
      .get(user.orgId, user.id);
    return row ? ({ id: row.id as WorkspaceId, name: row.name as string } satisfies Workspace) : undefined;
  }

  ensureWorkspace(user: Identity): Workspace {
    return this.#firstWorkspace(user) ?? this.#createWorkspace(user, DEFAULT_WORKSPACE_NAME);
  }

  listWorkspaces(user: Identity): Workspace[] {
    return this.#db
      .prepare("SELECT id, name FROM workspace WHERE org_id = ? AND owner_id = ? ORDER BY id")
      .all(user.orgId, user.id)
      .map((row) => ({ id: row.id as WorkspaceId, name: row.name as string }));
  }

  createChat(user: Identity, input: { workspaceId?: string; title?: string } = {}): ChatSummary | undefined {
    const title = input.title === undefined ? DEFAULT_CHAT_TITLE : normalizeTitle(input.title);
    if (!title) return undefined;
    const workspaceId = input.workspaceId ?? this.ensureWorkspace(user).id;
    return transaction(this.#db, () => {
      if (!this.#ownedWorkspace(user, workspaceId)) return undefined;
      const now = Date.now();
      const id = randomUUID();
      this.#db
        .prepare(
          `INSERT INTO chat (org_id, id, workspace_id, owner_id, title, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(user.orgId, id, workspaceId, user.id, title, now, now);
      return {
        id,
        orgId: user.orgId,
        workspaceId: workspaceId as WorkspaceId,
        ownerId: user.id,
        title,
        createdAt: now,
        updatedAt: now,
      };
    });
  }

  listChats(user: Identity, workspaceId?: string): ChatSummary[] | undefined {
    if (workspaceId !== undefined) {
      if (!this.#ownedWorkspace(user, workspaceId)) return undefined;
      return this.#db
        .prepare(
          `SELECT ${CHAT_SELECT} FROM chat
           WHERE org_id = ? AND owner_id = ? AND workspace_id = ?
           ORDER BY updated_at DESC, id DESC`,
        )
        .all(user.orgId, user.id, workspaceId)
        .map(toSummary);
    }
    return this.#db
      .prepare(
        `SELECT ${CHAT_SELECT} FROM chat
         WHERE org_id = ? AND owner_id = ?
         ORDER BY updated_at DESC, id DESC`,
      )
      .all(user.orgId, user.id)
      .map(toSummary);
  }

  getChat(user: Identity, chatId: string): ChatDetail | undefined {
    const row = this.#db
      .prepare(`SELECT ${CHAT_SELECT} FROM chat WHERE org_id = ? AND owner_id = ? AND id = ?`)
      .get(user.orgId, user.id, chatId);
    if (!row) return undefined;
    const turns = this.#db
      .prepare(`SELECT ${TURN_SELECT} FROM chat_turn WHERE org_id = ? AND chat_id = ? ORDER BY sequence ASC`)
      .all(user.orgId, chatId)
      .map(toTurn);
    return { chat: toSummary(row), turns };
  }

  renameChat(user: Identity, chatId: string, rawTitle: string): ChatSummary | undefined {
    const title = normalizeTitle(rawTitle);
    if (!title) return undefined;
    return transaction(this.#db, () => {
      const now = Date.now();
      const row = this.#db
        .prepare(
          `UPDATE chat SET title = ?, updated_at = ?
           WHERE org_id = ? AND owner_id = ? AND id = ?
           RETURNING ${CHAT_SELECT}`,
        )
        .get(title, now, user.orgId, user.id, chatId);
      return row ? toSummary(row) : undefined;
    });
  }

  deleteChat(user: Identity, chatId: string): "deleted" | "in_flight" | "not_found" {
    return transaction(this.#db, () => {
      const exists = this.#db
        .prepare("SELECT 1 FROM chat WHERE org_id = ? AND owner_id = ? AND id = ?")
        .get(user.orgId, user.id, chatId);
      if (!exists) return "not_found";
      const streaming = this.#db
        .prepare("SELECT 1 FROM chat_turn WHERE org_id = ? AND chat_id = ? AND state = 'streaming'")
        .get(user.orgId, chatId);
      if (streaming) return "in_flight";
      this.#db
        .prepare("DELETE FROM app_draft WHERE org_id = ? AND owner_id = ? AND chat_id = ? AND state <> 'confirmed'")
        .run(user.orgId, user.id, chatId);
      this.#db.prepare("DELETE FROM chat_turn WHERE org_id = ? AND chat_id = ?").run(user.orgId, chatId);
      this.#db
        .prepare("DELETE FROM chat WHERE org_id = ? AND owner_id = ? AND id = ?")
        .run(user.orgId, user.id, chatId);
      return "deleted";
    });
  }

  beginTurn(user: Identity, chatId: string, requestId: string, prompt: string): BeginTurnResult {
    return transaction(this.#db, () => {
      const chatRow = this.#db
        .prepare(`SELECT ${CHAT_SELECT} FROM chat WHERE org_id = ? AND owner_id = ? AND id = ?`)
        .get(user.orgId, user.id, chatId);
      if (!chatRow) return { status: "not_found" };

      const existing = this.#db
        .prepare(`SELECT ${TURN_SELECT} FROM chat_turn WHERE org_id = ? AND chat_id = ? AND request_id = ?`)
        .get(user.orgId, chatId, requestId);
      if (existing) return { status: "duplicate", turn: toTurn(existing) };

      const streaming = this.#db
        .prepare("SELECT 1 FROM chat_turn WHERE org_id = ? AND chat_id = ? AND state = 'streaming'")
        .get(user.orgId, chatId);
      if (streaming) return { status: "in_flight" };

      const prior = this.#db
        .prepare(
          `SELECT sequence, state, user_message AS userMessage, assistant_message AS assistantMessage
           FROM chat_turn WHERE org_id = ? AND chat_id = ? ORDER BY sequence ASC`,
        )
        .all(user.orgId, chatId);

      const history: ModelHistoryMessage[] = [];
      let budget = Math.max(0, MAX_HISTORY_CHARS - prompt.length);
      for (let i = prior.length - 1; i >= 0; i--) {
        const row = prior[i];
        if (row?.state !== "completed") continue;
        const userMessage = row.userMessage as string;
        const assistantMessage =
          typeof row.assistantMessage === "string" && row.assistantMessage.length > 0 ? row.assistantMessage : null;
        const turnChars = userMessage.length + (assistantMessage?.length ?? 0);
        if (turnChars > budget) break;
        budget -= turnChars;
        if (assistantMessage !== null) history.push({ role: "assistant", content: assistantMessage });
        history.push({ role: "user", content: userMessage });
      }
      history.reverse();
      history.push({ role: "user", content: prompt });

      const sequence = (prior.length > 0 ? Number(prior[prior.length - 1]?.sequence) : 0) + 1;
      const now = Date.now();
      const id = randomUUID();
      this.#db
        .prepare(
          `INSERT INTO chat_turn
             (org_id, chat_id, sequence, id, request_id, state, user_message, assistant_message, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'streaming', ?, NULL, ?, ?)`,
        )
        .run(user.orgId, chatId, sequence, id, requestId, prompt, now, now);

      const chat = toSummary(chatRow);
      const nextTitle = chat.title === DEFAULT_CHAT_TITLE ? autoTitle(prompt) : chat.title;
      this.#db
        .prepare("UPDATE chat SET title = ?, updated_at = ? WHERE org_id = ? AND id = ?")
        .run(nextTitle, now, user.orgId, chatId);

      return {
        status: "started",
        chat: { ...chat, title: nextTitle, updatedAt: now },
        turn: {
          id,
          chatId,
          sequence,
          requestId,
          state: "streaming",
          userMessage: prompt,
          assistantMessage: null,
          createdAt: now,
          updatedAt: now,
        },
        history,
      };
    });
  }

  finishTurn(
    orgId: OrgId,
    chatId: string,
    turnId: string,
    state: TerminalTurnState,
    assistantMessage: string | null,
  ): boolean {
    return transaction(this.#db, () => {
      const now = Date.now();
      const result = this.#db
        .prepare(
          `UPDATE chat_turn SET state = ?, assistant_message = ?, updated_at = ?
           WHERE org_id = ? AND chat_id = ? AND id = ? AND state = 'streaming'`,
        )
        .run(state, assistantMessage, now, orgId, chatId, turnId);
      if (result.changes === 0) return false;
      this.#db.prepare("UPDATE chat SET updated_at = ? WHERE org_id = ? AND id = ?").run(now, orgId, chatId);
      return true;
    });
  }

  recover(): number {
    return transaction(this.#db, () => {
      const result = this.#db
        .prepare("UPDATE chat_turn SET state = 'interrupted', updated_at = ? WHERE state = 'streaming'")
        .run(Date.now());
      return Number(result.changes);
    });
  }
}
