import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { type ChecklistSpec as AppSpec, checklistSpecSchema as appSpecSchema } from "@ag-os/agent";
import type { AppId, Identity, WorkspaceId } from "@ag-os/protocol";
import type { createChatSources } from "./chat-sources.ts";
import {
  chatIsSourced,
  effectiveRequirements,
  type Requirement,
  requirementGraph,
  requirementsOf,
  unverifiable,
} from "./data-requirements.ts";
import { transaction } from "./migrations.ts";
import type { SourceSelection } from "./source-rows.ts";

const entry = "checklist-app.js";
const template = readFileSync(new URL(entry, import.meta.url), "utf8");
const sourcedSpec: AppSpec = { version: 1, kind: "checklist", title: "Lista de la fuente", items: [] };

export type BlueprintSpec = Pick<AppSpec, "version" | "kind" | "title">;

/** How many items a list holds: its template refuses the next add. A list seeded from a source holds more. */
export const LIST_CAPACITY = 20;
export const SEEDED_LIST_CAPACITY = 100;

export function compileChecklist(input: AppSpec | BlueprintSpec, sourced = false) {
  const spec = sourced ? sourcedSpec : "items" in input ? appSpecSchema.parse(input) : { ...input, items: [] };
  const json = JSON.stringify({
    version: spec.version,
    kind: spec.kind,
    title: spec.title,
    items: spec.items,
    ...(sourced ? { maxItems: SEEDED_LIST_CAPACITY } : {}),
  });
  const source = template.replace('"__AGOS_CHECKLIST_SPEC__"', () => JSON.stringify(json));
  return { entry, files: [{ path: entry, bytes: Buffer.from(source) }] };
}

type ResolveSelection = ReturnType<typeof createChatSources>["resolveSelection"];
export type ProvisionChecklist = (
  user: Identity,
  workspaceId: WorkspaceId,
  spec: AppSpec | BlueprintSpec,
  seed?: { rows: string[]; requirements: readonly Requirement[] },
) => AppId;
type Draft = { id: string; spec: AppSpec; sourced?: true } & (
  | { state: "previewed" | "cancelled"; appId: null }
  | { state: "confirmed"; appId: AppId }
);

function toDraft(row: Record<string, SQLOutputValue>, items: string[] = []): Draft {
  return {
    id: row.id as string,
    ...(row.source_seed
      ? { spec: { ...sourcedSpec, items }, sourced: true as const }
      : { spec: appSpecSchema.parse(JSON.parse(row.spec as string)) }),
    ...(row.state === "confirmed"
      ? { state: "confirmed", appId: row.app_id as AppId }
      : { state: row.state as "previewed" | "cancelled", appId: null }),
  };
}

export class AppDrafts {
  #db: DatabaseSync;
  #provision: ProvisionChecklist;

  constructor(db: DatabaseSync, provision: ProvisionChecklist) {
    this.#db = db;
    this.#provision = provision;
  }

  create(user: Identity, chatId: string, input: AppSpec) {
    return this.#create(user, chatId, appSpecSchema.parse(input));
  }

  createFromSource(user: Identity, chatId: string, selection: SourceSelection, resolve: ResolveSelection) {
    return transaction(this.#db, () => {
      const seed = resolve(user, chatId, selection);
      if (!seed) return;
      const draft = this.#create(user, chatId, sourcedSpec, JSON.stringify(seed.provenance));
      return draft && toDraft({ id: draft.draftId, source_seed: 1, state: "previewed" }, seed.rows);
    });
  }

  #create(user: Identity, chatId: string, spec: AppSpec, sourceSeed: string | null = null) {
    const id = randomUUID();
    const now = Date.now();
    const inserted = this.#db
      .prepare(
        `INSERT INTO app_draft (org_id, id, workspace_id, owner_id, chat_id, spec, state, created_at, updated_at, source_seed)
         SELECT c.org_id, ?, c.workspace_id, c.owner_id, c.id, ?, 'previewed', ?, ?, ?
         FROM chat c JOIN workspace w ON w.org_id = c.org_id AND w.id = c.workspace_id AND w.owner_id = c.owner_id
         WHERE c.org_id = ? AND c.owner_id = ? AND c.id = ? AND ${chatIsSourced("c")} = ?`,
      )
      .run(id, JSON.stringify(spec), now, now, sourceSeed, user.orgId, user.id, chatId, sourceSeed ? 1 : 0);
    return inserted.changes === 1 ? { draftId: id } : undefined;
  }

  list(user: Identity, chatId: string, resolve?: ResolveSelection) {
    return this.#db
      .prepare(
        `SELECT id, spec, state, app_id, source_seed FROM app_draft
         WHERE org_id = ? AND owner_id = ? AND chat_id = ? ORDER BY created_at, id`,
      )
      .all(user.orgId, user.id, chatId)
      .map((row) =>
        toDraft(
          row,
          row.source_seed && row.state === "previewed"
            ? resolve?.(user, chatId, JSON.parse(row.source_seed as string))?.rows
            : undefined,
        ),
      );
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

  confirm(user: Identity, id: string, resolve?: ResolveSelection) {
    return transaction(this.#db, () => {
      const row = this.#owned(user, id);
      if (!row) return "not_found";
      if (!row.source_seed && row.externally_sourced === 1) return "source_restricted";
      const draft = toDraft(row);
      if (draft.state === "cancelled") return "cancelled";
      if (draft.appId) return { appId: draft.appId };
      const seed = row.source_seed && resolve?.(user, row.chat_id as string, JSON.parse(row.source_seed as string));
      if (row.source_seed && !seed) return "source_unavailable";
      const requirements = seed
        ? requirementsOf(this.#db, user.orgId, { kind: "chat", id: row.chat_id as string })
        : [];
      const appId = this.#provision(
        user,
        row.workspace_id as WorkspaceId,
        draft.spec,
        seed ? { rows: seed.rows, requirements: requirements.length ? requirements : [unverifiable()] } : undefined,
      );
      this.#db
        .prepare("UPDATE app_draft SET state = 'confirmed', app_id = ?, updated_at = ? WHERE org_id = ? AND id = ?")
        .run(appId, Date.now(), user.orgId, id);
      return { appId };
    });
  }

  apps(user: Identity) {
    const graph = requirementGraph(this.#db, user.orgId);
    return this.#db
      .prepare(
        `SELECT a.id, a.name FROM app a
         JOIN shell_app_spec d ON d.org_id = a.org_id AND d.app_id = a.id
         JOIN workspace w ON w.org_id = a.org_id AND w.id = a.workspace_id
         WHERE a.org_id = ? AND w.owner_id = ? ORDER BY d.updated_at DESC, a.id`,
      )
      .all(user.orgId, user.id)
      .map(({ id, name }) => ({
        id: id as AppId,
        name: name as string,
        ...(graph.effective(id as string).length ? { private: true } : {}),
      }));
  }

  /**
   * One list of the owner. `private` follows its effective requirements, which a grant or a flow can grow. `capacity`
   * follows its template, which only a seed from a source sets, so a list that turns private keeps its capacity.
   */
  app(user: Identity, id: string) {
    const row = this.#db
      .prepare(
        `SELECT a.id, EXISTS (
           SELECT 1 FROM app_draft s WHERE s.org_id = a.org_id AND s.app_id = a.id AND s.source_seed IS NOT NULL
         ) AS seeded FROM app a
         JOIN shell_app_spec d ON d.org_id = a.org_id AND d.app_id = a.id
         JOIN workspace w ON w.org_id = a.org_id AND w.id = a.workspace_id
         WHERE a.org_id = ? AND w.owner_id = ? AND a.id = ?`,
      )
      .get(user.orgId, user.id, id);
    return row
      ? {
          id: row.id as AppId,
          private: effectiveRequirements(this.#db, user.orgId, row.id as string).length > 0,
          capacity: row.seeded === 1 ? SEEDED_LIST_CAPACITY : LIST_CAPACITY,
        }
      : undefined;
  }

  #owned(user: Identity, id: string) {
    return this.#db
      .prepare(
        `SELECT d.id, d.spec, d.state, d.app_id, d.workspace_id, d.chat_id, d.source_seed, ${chatIsSourced("c")} AS externally_sourced FROM app_draft d
         JOIN workspace w ON w.org_id = d.org_id AND w.id = d.workspace_id AND w.owner_id = d.owner_id
         LEFT JOIN chat c ON c.org_id = d.org_id AND c.id = d.chat_id AND c.owner_id = d.owner_id
         WHERE d.org_id = ? AND d.owner_id = ? AND d.id = ?`,
      )
      .get(user.orgId, user.id, id);
  }
}
