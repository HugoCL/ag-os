import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { type AppSpec, appSpecSchema } from "@ag-os/agent";
import type { AppId, Identity, WorkspaceId } from "@ag-os/protocol";
import { transaction } from "./migrations.ts";

const entry = "checklist-app.js";
const template = readFileSync(new URL(entry, import.meta.url), "utf8");

export function compileChecklist(input: AppSpec) {
  const spec = appSpecSchema.parse(input);
  const json = JSON.stringify({ version: spec.version, kind: spec.kind, title: spec.title, items: spec.items });
  const source = template.replace('"__AGOS_CHECKLIST_SPEC__"', () => JSON.stringify(json));
  return { entry, files: [{ path: entry, bytes: Buffer.from(source) }] };
}

type Draft = { id: string; spec: AppSpec } & (
  | { state: "previewed" | "cancelled"; appId: null }
  | { state: "confirmed"; appId: AppId }
);

function toDraft(row: Record<string, SQLOutputValue>): Draft {
  return {
    id: row.id as string,
    spec: appSpecSchema.parse(JSON.parse(row.spec as string)),
    ...(row.state === "confirmed"
      ? { state: "confirmed", appId: row.app_id as AppId }
      : { state: row.state as "previewed" | "cancelled", appId: null }),
  };
}

export class AppDrafts {
  #db: DatabaseSync;
  #provision: (user: Identity, workspaceId: WorkspaceId, spec: AppSpec) => AppId;

  constructor(db: DatabaseSync, provision: (user: Identity, workspaceId: WorkspaceId, spec: AppSpec) => AppId) {
    this.#db = db;
    this.#provision = provision;
  }

  create(user: Identity, chatId: string, input: AppSpec) {
    const spec = appSpecSchema.parse(input);
    const id = randomUUID();
    const now = Date.now();
    const inserted = this.#db
      .prepare(
        `INSERT INTO app_draft (org_id, id, workspace_id, owner_id, chat_id, spec, state, created_at, updated_at)
         SELECT c.org_id, ?, c.workspace_id, c.owner_id, c.id, ?, 'previewed', ?, ?
         FROM chat c JOIN workspace w ON w.org_id = c.org_id AND w.id = c.workspace_id AND w.owner_id = c.owner_id
         WHERE c.org_id = ? AND c.owner_id = ? AND c.id = ? AND c.externally_sourced = 0`,
      )
      .run(id, JSON.stringify(spec), now, now, user.orgId, user.id, chatId);
    return inserted.changes === 1 ? { draftId: id } : undefined;
  }

  list(user: Identity, chatId: string) {
    return this.#db
      .prepare(
        `SELECT id, spec, state, app_id FROM app_draft
         WHERE org_id = ? AND owner_id = ? AND chat_id = ? ORDER BY created_at, id`,
      )
      .all(user.orgId, user.id, chatId)
      .map(toDraft);
  }

  cancel(user: Identity, id: string) {
    return transaction(this.#db, () => {
      const row = this.#owned(user, id);
      if (!row) return "not_found";
      if (row.state === "confirmed") return "confirmed";
      if (row.state === "previewed") {
        this.#db
          .prepare("UPDATE app_draft SET state = 'cancelled', updated_at = ? WHERE org_id = ? AND id = ?")
          .run(Date.now(), user.orgId, id);
      }
      return "cancelled";
    });
  }

  confirm(user: Identity, id: string) {
    return transaction(this.#db, () => {
      const row = this.#owned(user, id);
      if (!row) return "not_found";
      if (row.externally_sourced === 1) return "source_restricted";
      const draft = toDraft(row);
      if (draft.state === "cancelled") return "cancelled";
      if (draft.appId) return { appId: draft.appId };
      const appId = this.#provision(user, row.workspace_id as WorkspaceId, draft.spec);
      this.#db
        .prepare("UPDATE app_draft SET state = 'confirmed', app_id = ?, updated_at = ? WHERE org_id = ? AND id = ?")
        .run(appId, Date.now(), user.orgId, id);
      return { appId };
    });
  }

  apps(user: Identity) {
    return this.#db
      .prepare(
        `SELECT a.id, a.name FROM app a
         JOIN app_draft d ON d.org_id = a.org_id AND d.app_id = a.id
         JOIN workspace w ON w.org_id = a.org_id AND w.id = a.workspace_id
         WHERE a.org_id = ? AND w.owner_id = ? ORDER BY d.updated_at DESC, a.id`,
      )
      .all(user.orgId, user.id) as { id: AppId; name: string }[];
  }

  app(user: Identity, id: string) {
    return this.#db
      .prepare(
        `SELECT a.id FROM app a
         JOIN app_draft d ON d.org_id = a.org_id AND d.app_id = a.id
         JOIN workspace w ON w.org_id = a.org_id AND w.id = a.workspace_id
         WHERE a.org_id = ? AND w.owner_id = ? AND a.id = ?`,
      )
      .get(user.orgId, user.id, id)?.id as AppId | undefined;
  }

  #owned(user: Identity, id: string) {
    return this.#db
      .prepare(
        `SELECT d.id, d.spec, d.state, d.app_id, d.workspace_id, c.externally_sourced FROM app_draft d
         JOIN workspace w ON w.org_id = d.org_id AND w.id = d.workspace_id AND w.owner_id = d.owner_id
         LEFT JOIN chat c ON c.org_id = d.org_id AND c.id = d.chat_id AND c.owner_id = d.owner_id
         WHERE d.org_id = ? AND d.owner_id = ? AND d.id = ?`,
      )
      .get(user.orgId, user.id, id);
  }
}
