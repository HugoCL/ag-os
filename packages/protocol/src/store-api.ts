import type { AppId, BundleId, OrgId, WorkspaceId } from "./ids.ts";

export type Runtime = "isolate" | "container";
export type Workspace = { id: WorkspaceId; name: string };
export type App = { id: AppId; name: string; workspaceId: WorkspaceId; bundleId: BundleId; runtime: Runtime };
export type Bundle = { id: BundleId };
export type BundleFile = { path: string; bytes: Uint8Array };
export type AuditKind = "org.create" | "workspace.create" | "bundle.upload" | "app.create";
export type AuditEvent = {
  orgId: OrgId;
  sequence: number;
  at: string;
  kind: AuditKind;
  subjectId: string;
  previousHash: string | null;
  hash: string;
};

export interface StoreApi {
  createWorkspace(name: string): Workspace;
  listWorkspaces(): Workspace[];
  uploadBundle(entry: string, files: BundleFile[]): Bundle;
  createApp(name: string, workspaceId: string, bundleId: string, runtime: string): App;
  listApps(): App[];
  listAudit(): AuditEvent[];
}
