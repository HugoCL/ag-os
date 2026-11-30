import type { DatabaseSync } from "node:sqlite";
import type { AppId, Identity, WorkspaceId } from "@ag-os/protocol";
import type { BlueprintSpec, ProvisionChecklist } from "./app-drafts.ts";
import type { Audit } from "./audit.ts";
import type { ChatStore } from "./chat-store.ts";
import { effectiveRequirements } from "./data-requirements.ts";
import { transaction } from "./migrations.ts";
import { type RecipientGrants, shareVersion } from "./recipient-grants.ts";

export class Blueprints {
  private readonly db: DatabaseSync;
  private readonly chats: ChatStore;
  private readonly provision: ProvisionChecklist;
  private readonly audit: Audit;
  readonly grants: RecipientGrants<BlueprintSpec>;

  constructor(
    db: DatabaseSync,
    chats: ChatStore,
    provision: ProvisionChecklist,
    audit: Audit,
    grants: RecipientGrants<BlueprintSpec>,
  ) {
    this.db = db;
    this.chats = chats;
    this.provision = provision;
    this.audit = audit;
    this.grants = grants;
  }

  preview(user: Identity, appId: string) {
    const row = this.db
      .prepare(
        `SELECT d.spec
         FROM app a JOIN shell_app_spec d ON d.org_id = a.org_id AND d.app_id = a.id
         JOIN workspace w ON w.org_id = a.org_id AND w.id = a.workspace_id
         WHERE a.org_id = ? AND w.owner_id = ? AND a.id = ?`,
      )
      .get(user.orgId, user.id, appId);
    if (!row) return { status: "not_found" } as const;
    if (effectiveRequirements(this.db, user.orgId, appId).length > 0) return { status: "private" } as const;
    const { version, kind, title } = JSON.parse(row.spec as string) as BlueprintSpec;
    const spec = { version, kind, title };
    return { status: "ready", spec, version: shareVersion(spec) } as const;
  }

  issue(user: Identity, appId: string, email: string, version: string) {
    return transaction(this.db, () => {
      const preview = this.preview(user, appId);
      if (preview.status !== "ready") return preview;
      if (preview.version !== version) return { status: "changed" } as const;
      return this.grants.issue(user, email, preview.spec, []);
    });
  }

  install(user: Identity, shareId: string, requestedWorkspace: WorkspaceId | null, requestId: string) {
    return transaction(this.db, () => {
      const read = this.grants.read(user, shareId);
      if (read.status !== "ready" || (requestedWorkspace && !this.chats.ownsWorkspace(user, requestedWorkspace)))
        return "not_found";
      const existing = this.db
        .prepare(
          `SELECT app_id, share_id, workspace_id FROM blueprint_install
           WHERE org_id = ? AND recipient_id = ? AND request_id = ?`,
        )
        .get(user.orgId, user.id, requestId);
      if (existing) {
        if (existing.share_id !== shareId || (requestedWorkspace && requestedWorkspace !== existing.workspace_id)) {
          return "request_conflict";
        }
        if (!this.chats.ownsWorkspace(user, existing.workspace_id as string)) return "not_found";
        return { appId: existing.app_id as AppId };
      }
      const workspaceId = requestedWorkspace ?? this.chats.ensureWorkspace(user).id;
      const spec = read.payload;
      const appId = this.provision(user, workspaceId, spec);
      this.db
        .prepare(
          `INSERT INTO blueprint_install (org_id, recipient_id, request_id, share_id, workspace_id, app_id, spec, installed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(user.orgId, user.id, requestId, shareId, workspaceId, appId, JSON.stringify(spec), Date.now());
      this.audit.append(user.orgId, "blueprint_share.install", shareId, null, user.id);
      return { appId };
    });
  }
}
