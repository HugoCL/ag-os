import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { type AgentProfile, agentProfileSchema, type SourceReference, type UiSurfaceV1 } from "@ag-os/agent";
import type { Identity, OrgId, UserId, Workspace, WorkspaceId } from "@ag-os/protocol";
import { chatIsSourced, mcpSource, recordRequirements } from "./data-requirements.ts";
import { transaction } from "./migrations.ts";

export type TurnState = "streaming" | "completed" | "cancelled" | "failed" | "interrupted";
export type TerminalTurnState = Exclude<TurnState, "streaming">;

export type ChatSummary = {
  id: string;
  orgId: OrgId;
  workspaceId: WorkspaceId;
  ownerId: UserId;
  title: string;
  externallySourced: boolean;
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
  displaySurfaces: UiSurfaceV1[];
  sourceIds: string[];
  createdAt: number;
  updatedAt: number;
};

type SourceRecord = SourceReference & { sourceId: string; sourceKey: string; excerpt: string };
type SourceResult = Omit<SourceRecord, "id"> & { credentialRef: string; rows?: string[] };

export type ChatDetail = {
  chat: ChatSummary;
  turns: ChatTurn[];
};

export type ModelHistoryMessage = {
  role: "user" | "assistant";
  content: string;
};

const pinnedProfileSchema = agentProfileSchema.pick({
  id: true,
  version: true,
  name: true,
  instructions: true,
  tools: true,
  sources: true,
  starters: true,
});

export type PinnedProfile = Pick<
  AgentProfile,
  "id" | "version" | "name" | "instructions" | "tools" | "sources" | "starters"
>;

export type BeginTurnResult =
  | {
      status: "started";
      chat: ChatSummary;
      turn: ChatTurn;
      history: ModelHistoryMessage[];
      profile: PinnedProfile | undefined;
    }
  | { status: "duplicate"; chat: ChatSummary; turn: ChatTurn }
  | { status: "agent_disabled" }
  | { status: "in_flight" }
  | { status: "source_history_denied" }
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
    externallySourced: row.externallySourced === 1,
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
    displaySurfaces: JSON.parse(row.displaySurfaces as string) as UiSurfaceV1[],
    sourceIds: row.sourceIds ? JSON.parse(row.sourceIds as string) : [],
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

const CHAT_SELECT = `id, org_id AS orgId, workspace_id AS workspaceId, owner_id AS ownerId, title, ${chatIsSourced("chat")} AS externallySourced, created_at AS createdAt, updated_at AS updatedAt`;
const TURN_SELECT = `id, chat_id AS chatId, sequence, request_id AS requestId, state, user_message AS userMessage, assistant_message AS assistantMessage, display_surfaces AS displaySurfaces, source_ids AS sourceIds, created_at AS createdAt, updated_at AS updatedAt`;

export class ChatStore {
  #db: DatabaseSync;
  #createWorkspace: (user: Identity, name: string) => Workspace;

  constructor(db: DatabaseSync, createWorkspace: (user: Identity, name: string) => Workspace) {
    this.#db = db;
    this.#createWorkspace = createWorkspace;
  }

  ownsWorkspace(user: Identity, workspaceId: string): boolean {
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

  createChat(
    user: Identity,
    input: { workspaceId?: string; title?: string; agentProfile?: AgentProfile | undefined } = {},
  ): ChatSummary | undefined {
    const title = input.title === undefined ? DEFAULT_CHAT_TITLE : normalizeTitle(input.title);
    if (!title) return undefined;
    const workspaceId = input.workspaceId ?? this.ensureWorkspace(user).id;
    let pinned: string | null = null;
    if (input.agentProfile) {
      const { id, version, name, instructions, tools, sources, starters } = input.agentProfile;
      pinned = JSON.stringify(pinnedProfileSchema.parse({ id, version, name, instructions, tools, sources, starters }));
    }
    return transaction(this.#db, () => {
      if (!this.ownsWorkspace(user, workspaceId)) return undefined;
      const now = Date.now();
      const id = randomUUID();
      this.#db
        .prepare(
          `INSERT INTO chat (org_id, id, workspace_id, owner_id, title, created_at, updated_at, agent_profile)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(user.orgId, id, workspaceId, user.id, title, now, now, pinned);
      return {
        id,
        orgId: user.orgId,
        workspaceId: workspaceId as WorkspaceId,
        ownerId: user.id,
        title,
        externallySourced: false,
        createdAt: now,
        updatedAt: now,
      };
    });
  }

  listChats(user: Identity, workspaceId?: string): ChatSummary[] | undefined {
    if (workspaceId !== undefined) {
      if (!this.ownsWorkspace(user, workspaceId)) return undefined;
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

  getChatSummary(user: Identity, chatId: string): ChatSummary | undefined {
    const row = this.#db
      .prepare(`SELECT ${CHAT_SELECT} FROM chat WHERE org_id = ? AND owner_id = ? AND id = ?`)
      .get(user.orgId, user.id, chatId);
    return row ? toSummary(row) : undefined;
  }

  getChat(user: Identity, chatId: string): ChatDetail | undefined {
    const chat = this.getChatSummary(user, chatId);
    if (!chat) return undefined;
    const turns = this.#db
      .prepare(`SELECT ${TURN_SELECT} FROM chat_turn WHERE org_id = ? AND chat_id = ? ORDER BY sequence ASC`)
      .all(user.orgId, chatId)
      .map(toTurn);
    return { chat, turns };
  }

  pinnedProfile(user: Identity, chatId: string): PinnedProfile | "invalid" | undefined {
    const row = this.#db
      .prepare("SELECT agent_profile AS profile FROM chat WHERE org_id = ? AND owner_id = ? AND id = ?")
      .get(user.orgId, user.id, chatId);
    if (typeof row?.profile !== "string") return undefined;
    const parsed = pinnedProfileSchema.safeParse(JSON.parse(row.profile));
    return parsed.success ? parsed.data : "invalid";
  }

  pinsProfile(org: OrgId, profileId: string) {
    return (
      this.#db
        .prepare("SELECT 1 FROM chat WHERE org_id = ? AND json_extract(agent_profile, '$.id') = ? LIMIT 1")
        .get(org, profileId) !== undefined
    );
  }

  canReadSource(user: Identity, chatId: string, turnId: string, sourceId: string) {
    const turn = this.#db
      .prepare(
        `SELECT turn.source_ids AS sourceIds FROM chat_turn turn
         JOIN chat ON chat.org_id = turn.org_id AND chat.id = turn.chat_id
         WHERE chat.org_id = ? AND chat.owner_id = ? AND chat.id = ? AND turn.id = ? AND turn.state = 'streaming'`,
      )
      .get(user.orgId, user.id, chatId, turnId);
    return !!turn?.sourceIds && (JSON.parse(turn.sourceIds as string) as string[]).includes(sourceId);
  }

  recordSource(user: Identity, chatId: string, turnId: string, result: SourceResult) {
    return transaction(this.#db, () => {
      if (!this.canReadSource(user, chatId, turnId, result.sourceId)) return undefined;
      const id = randomUUID();
      this.#db
        .prepare(
          `INSERT INTO chat_source_result (org_id, id, turn_id, source_id, source_key, label, excerpt, rows)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          user.orgId,
          id,
          turnId,
          result.sourceId,
          result.sourceKey,
          result.label,
          result.excerpt,
          result.rows ? JSON.stringify(result.rows) : null,
        );
      recordRequirements(this.#db, user.orgId, { kind: "chat", id: chatId }, [mcpSource(result)]);
      return { id, label: result.label };
    });
  }

  sourceReferences(user: Identity, chatId: string): (Omit<SourceRecord, "excerpt"> & { turnId: string })[] {
    return this.#db
      .prepare(
        `SELECT source.id, source.source_id AS sourceId, source.source_key AS sourceKey, source.label, source.turn_id AS turnId
       FROM chat_source_result source
       JOIN chat_turn turn ON turn.org_id = source.org_id AND turn.id = source.turn_id
       JOIN chat ON chat.org_id = turn.org_id AND chat.id = turn.chat_id
       WHERE chat.org_id = ? AND chat.owner_id = ? AND chat.id = ? ORDER BY source.source_id`,
      )
      .all(user.orgId, user.id, chatId) as (Omit<SourceRecord, "excerpt"> & { turnId: string })[];
  }

  sourceExcerpt(user: Identity, id: string) {
    const row = this.#db
      .prepare(
        `SELECT source.id, source.source_id AS sourceId, source.source_key AS sourceKey, source.label,
              source.excerpt, source.rows, chat.workspace_id AS workspaceId, chat.id AS chatId,
              turn.id AS turnId, turn.state
       FROM chat_source_result source
       JOIN chat_turn turn ON turn.org_id = source.org_id AND turn.id = source.turn_id
       JOIN chat ON chat.org_id = turn.org_id AND chat.id = turn.chat_id
         JOIN workspace w ON w.org_id = chat.org_id AND w.id = chat.workspace_id AND w.owner_id = chat.owner_id
         WHERE chat.org_id = ? AND chat.owner_id = ? AND source.id = ?`,
      )
      .get(user.orgId, user.id, id) as
      | (SourceRecord & {
          workspaceId: string;
          chatId: string;
          turnId: string;
          state: TurnState;
          rows: string | null;
        })
      | undefined;
    if (!row) return;
    return { ...row, rows: row.state === "completed" && row.rows ? (JSON.parse(row.rows) as string[]) : undefined };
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
      this.#db
        .prepare("DELETE FROM composed_app WHERE org_id = ? AND owner_id = ? AND chat_id = ? AND app_id IS NULL")
        .run(user.orgId, user.id, chatId);
      this.#db.prepare("DELETE FROM chat_turn WHERE org_id = ? AND chat_id = ?").run(user.orgId, chatId);
      this.#db
        .prepare("DELETE FROM chat WHERE org_id = ? AND owner_id = ? AND id = ?")
        .run(user.orgId, user.id, chatId);
      return "deleted";
    });
  }

  beginTurn(
    user: Identity,
    chatId: string,
    requestId: string,
    prompt: string,
    sourceIds: string[] = [],
    canSendSourceHistory = true,
    isProfileOff: (id: string) => boolean = () => true,
  ): BeginTurnResult {
    return transaction(this.#db, () => {
      const chat = this.getChatSummary(user, chatId);
      if (!chat || !this.ownsWorkspace(user, chat.workspaceId)) return { status: "not_found" };

      const existing = this.#db
        .prepare(`SELECT ${TURN_SELECT} FROM chat_turn WHERE org_id = ? AND chat_id = ? AND request_id = ?`)
        .get(user.orgId, chatId, requestId);
      if (existing) return { status: "duplicate", chat, turn: toTurn(existing) };
      const profile = this.pinnedProfile(user, chatId);
      if (profile === "invalid" || (profile && isProfileOff(profile.id))) return { status: "agent_disabled" };
      if (chat.externallySourced && !canSendSourceHistory) return { status: "source_history_denied" };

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
             (org_id, chat_id, sequence, id, request_id, state, user_message, assistant_message, created_at, updated_at, source_ids)
           VALUES (?, ?, ?, ?, ?, 'streaming', ?, NULL, ?, ?, ?)`,
        )
        .run(
          user.orgId,
          chatId,
          sequence,
          id,
          requestId,
          prompt,
          now,
          now,
          sourceIds.length ? JSON.stringify(sourceIds) : null,
        );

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
          displaySurfaces: [],
          sourceIds,
          createdAt: now,
          updatedAt: now,
        },
        history,
        profile,
      };
    });
  }

  finishTurn(
    orgId: OrgId,
    chatId: string,
    turnId: string,
    state: TerminalTurnState,
    assistantMessage: string | null,
    displaySurfaces: readonly UiSurfaceV1[] = [],
  ): boolean {
    return transaction(this.#db, () => {
      const now = Date.now();
      const result = this.#db
        .prepare(
          `UPDATE chat_turn SET state = ?, assistant_message = ?, display_surfaces = ?, updated_at = ?
           WHERE org_id = ? AND chat_id = ? AND id = ? AND state = 'streaming'`,
        )
        .run(state, assistantMessage, JSON.stringify(displaySurfaces), now, orgId, chatId, turnId);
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
