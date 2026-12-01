import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import {
  boardStatusField,
  type CompositionSpec,
  compositionBlocks,
  compositionSpecSchema,
  type SalesSnapshot,
  salesSnapshotSchema,
  usesSales,
} from "@ag-os/agent";
import type { AppId, Identity, OrgId, ResourceId, UserId, WorkspaceId } from "@ag-os/protocol";
import { type PolicySnapshot, resolveSales, type SalesBinding } from "./chat-sources.ts";
import { parseRequirements, recordRequirements, requirementsOf, verifyRequirements } from "./data-requirements.ts";
import { transaction } from "./migrations.ts";
import { kv } from "./resources.ts";

export const compositionEntry = "composed-app.js";
const compositionTemplate = readFileSync(new URL(compositionEntry, import.meta.url), "utf8");

export function compileComposition(spec: CompositionSpec) {
  const blocks = compositionBlocks(spec);
  const records = blocks.filter((block) => block.kind === "form" && "fields" in block);
  const boards = blocks.filter((block) => block.kind === "board");
  const fields = {
    add: blocks.flatMap((block) => (block.kind === "form" && "label" in block ? [block.collection] : [])),
    rows: Object.fromEntries(
      records.map((block) => [
        block.collection,
        block.fields.map((field) => (field.kind === "select" ? field.options : null)),
      ]),
    ),
    identified: blocks.flatMap((block) =>
      block.kind === "detail" || block.kind === "board" ? [block.collection] : [],
    ),
    boards: Object.fromEntries(
      boards.flatMap((board) => {
        const form = records.find((form) => form.collection === board.collection);
        const status = form && boardStatusField(form.fields, board.statusField);
        return status ? [[board.collection, status]] : [];
      }),
    ),
    toggle: blocks.flatMap((block) => (block.kind === "checklist" ? [block.collection] : [])),
  };
  return [
    {
      path: compositionEntry,
      bytes: Buffer.from(
        compositionTemplate.replace('"__AGOS_COMPOSITION_FIELDS__"', () => JSON.stringify(JSON.stringify(fields))),
      ),
    },
  ];
}

type Row = {
  id: string;
  chat_id: string;
  owner_id: UserId;
  workspace_id: WorkspaceId;
  spec: string;
  binding: string | null;
  context_requirements: string | null;
  source_query: string | null;
  snapshot: string | null;
  app_id: AppId | null;
  resource_id: ResourceId | null;
};
type Provision = (
  user: Identity,
  workspace: WorkspaceId,
  spec: CompositionSpec,
  sourced: boolean,
) => {
  appId: AppId;
  stateId: ResourceId;
  resourceId: ResourceId | null;
};

export class Compositions {
  private readonly db: DatabaseSync;
  private readonly policy: () => PolicySnapshot;
  private readonly provision: Provision;

  constructor(db: DatabaseSync, policy: () => PolicySnapshot, provision: Provision) {
    this.db = db;
    this.policy = policy;
    this.provision = provision;
  }

  #allowed(user: Identity, row: Row) {
    return !!this.#authorized(user, row);
  }

  #authorized(user: Pick<Identity, "orgId" | "id">, row: Row) {
    return (
      row.owner_id === user.id &&
      !!this.db
        .prepare("SELECT 1 FROM workspace WHERE org_id = ? AND id = ? AND owner_id = ?")
        .get(user.orgId, row.workspace_id, user.id) &&
      this.#sourcesAllowed(user, row)
    );
  }

  #requirements(orgId: OrgId, row: Row) {
    return row.context_requirements === null
      ? requirementsOf(this.db, orgId, { kind: "chat", id: row.chat_id })
      : parseRequirements(row.context_requirements);
  }

  #sourcesAllowed(user: Pick<Identity, "orgId" | "id">, row: Row) {
    if (!row.binding) return true;
    const policy = this.policy();
    const requirements = this.#requirements(user.orgId, row);
    return (
      !!requirements &&
      verifyRequirements({ user, workspaceIds: [row.workspace_id] }, requirements, policy) &&
      !!resolveSales(policy, user, row.workspace_id, JSON.parse(row.binding) as SalesBinding)
    );
  }

  create(
    user: Identity,
    chatId: string,
    workspace: WorkspaceId,
    spec: CompositionSpec,
    source?: {
      binding: SalesBinding;
      snapshot: SalesSnapshot;
      query: string;
    },
  ) {
    const requirements = requirementsOf(this.db, user.orgId, { kind: "chat", id: chatId });
    if (usesSales(spec) !== !!source) return;
    if (source) {
      const policy = this.policy();
      if (
        !resolveSales(policy, user, workspace, source.binding) ||
        !verifyRequirements({ user, workspaceIds: [workspace] }, requirements, policy)
      )
        return;
    } else if (requirements.length) return;
    const id = randomUUID();
    const inserted = this.db
      .prepare(`
      INSERT INTO composed_app (org_id, id, chat_id, workspace_id, owner_id, spec, binding, snapshot, context_requirements, source_query)
      SELECT c.org_id, ?, c.id, c.workspace_id, c.owner_id, ?, ?, ?, ?, ?
      FROM chat c JOIN workspace w ON w.org_id = c.org_id AND w.id = c.workspace_id AND w.owner_id = c.owner_id
      WHERE c.org_id = ? AND c.id = ? AND c.workspace_id = ? AND c.owner_id = ?
    `)
      .run(
        id,
        JSON.stringify(compositionSpecSchema.parse(spec)),
        source ? JSON.stringify(source.binding) : null,
        source ? JSON.stringify(salesSnapshotSchema.parse(source.snapshot)) : null,
        JSON.stringify(requirements),
        source?.query ?? null,
        user.orgId,
        chatId,
        workspace,
        user.id,
      );
    return inserted.changes ? { draftId: id } : undefined;
  }

  list(user: Identity, chatId: string) {
    const rows = this.db
      .prepare(
        "SELECT * FROM composed_app WHERE org_id = ? AND chat_id = ? AND owner_id = ? AND app_id IS NULL ORDER BY rowid",
      )
      .all(user.orgId, chatId, user.id) as Row[];
    return rows
      .filter((row) => this.#allowed(user, row))
      .map((row) => ({
        id: row.id,
        spec: compositionSpecSchema.parse(JSON.parse(row.spec)),
        ...(row.snapshot
          ? { snapshot: salesSnapshotSchema.parse(JSON.parse(row.snapshot)), sourced: true as const }
          : {}),
        state: "previewed" as const,
        appId: null,
      }));
  }

  apps(user: Identity) {
    const rows = this.db
      .prepare(
        "SELECT * FROM composed_app WHERE org_id = ? AND owner_id = ? AND app_id IS NOT NULL ORDER BY rowid DESC",
      )
      .all(user.orgId, user.id) as Row[];
    return rows
      .filter((row) => this.#allowed(user, row))
      .map((row) => ({
        id: row.app_id,
        name: compositionSpecSchema.parse(JSON.parse(row.spec)).title,
        ...(row.binding ? { private: true as const } : {}),
        kind: "composition" as const,
      }));
  }

  decide(user: Identity, id: string, confirm: boolean) {
    return transaction(this.db, () => {
      const row = this.db
        .prepare("SELECT * FROM composed_app WHERE org_id = ? AND id = ? AND owner_id = ?")
        .get(user.orgId, id, user.id) as Row | undefined;
      if (!row) return;
      if (!confirm) {
        if (row.app_id) return "confirmed";
        this.db.prepare("DELETE FROM composed_app WHERE org_id = ? AND id = ?").run(user.orgId, id);
        return "cancelled";
      }
      if (!this.#allowed(user, row)) return "source_unavailable";
      if (row.app_id) return { appId: row.app_id };
      const spec = compositionSpecSchema.parse(JSON.parse(row.spec));
      const { appId, resourceId, stateId } = this.provision(user, row.workspace_id, spec, !!row.binding);
      const state = Object.fromEntries(
        compositionBlocks(spec).flatMap((block) =>
          block.kind === "checklist" ? [[block.collection, block.items.map((text) => ({ text, done: false }))]] : [],
        ),
      );
      kv.methods.put.run(this.db, { org: user.orgId, id: stateId }, ["state", state]);
      if (resourceId && row.binding && row.snapshot) {
        const binding = JSON.parse(row.binding) as SalesBinding;
        recordRequirements(this.db, user.orgId, { kind: "app", id: appId }, [
          ...(this.#requirements(user.orgId, row) ?? []),
          binding,
        ]);
        recordRequirements(this.db, user.orgId, { kind: "resource", id: resourceId }, [binding]);
        kv.methods.put.run(this.db, { org: user.orgId, id: resourceId }, ["snapshot", JSON.parse(row.snapshot)]);
      }
      this.db
        .prepare("UPDATE composed_app SET app_id = ?, resource_id = ?, snapshot = NULL WHERE org_id = ? AND id = ?")
        .run(appId, resourceId, user.orgId, id);
      return { appId };
    });
  }

  open(user: Identity, appId: string) {
    const row = this.db
      .prepare("SELECT * FROM composed_app WHERE org_id = ? AND app_id = ? AND owner_id = ?")
      .get(user.orgId, appId, user.id) as Row | undefined;
    if (!row?.app_id) return;
    if (!this.#allowed(user, row)) return "source_unavailable";
    return {
      id: row.app_id,
      resourceId: row.resource_id,
      workspaceId: row.workspace_id,
      binding: row.binding ? (JSON.parse(row.binding) as SalesBinding) : null,
      query: row.source_query,
      spec: compositionSpecSchema.parse(JSON.parse(row.spec)),
      authorized: () => this.#allowed(user, row),
    };
  }

  replace(user: Identity, appId: AppId, snapshot: SalesSnapshot) {
    return transaction(this.db, () => {
      const current = this.open(user, appId);
      if (!current || typeof current === "string" || !current.resourceId) return false;
      kv.methods.put.run(this.db, { org: user.orgId, id: current.resourceId }, [
        "snapshot",
        salesSnapshotSchema.parse(snapshot),
      ]);
      return true;
    });
  }

  permitsResource(
    orgId: OrgId,
    appId: AppId,
    resourceId: ResourceId,
    userId: UserId | "local-owner" | undefined,
    write: boolean,
  ) {
    const row = this.db
      .prepare("SELECT * FROM composed_app WHERE org_id = ? AND resource_id = ?")
      .get(orgId, resourceId) as Row | undefined;
    return (
      !row ||
      (!write &&
        row.app_id === appId &&
        userId !== undefined &&
        userId !== "local-owner" &&
        !!this.#authorized({ orgId, id: userId }, row))
    );
  }
}
