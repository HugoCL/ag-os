import type { ActionId, AppId, BundleId, GrantId, OrgId, ProcessId, ResourceId, UserId, WorkspaceId } from "./ids.ts";
import type { JsonValue } from "./json.ts";

export type Runtime = "isolate" | "container";
export type Workspace = { id: WorkspaceId; name: string };
export type App = { id: AppId; name: string; workspaceId: WorkspaceId; bundleId: BundleId; runtime: Runtime };
export type Bundle = { id: BundleId };
export type BundleFile = { path: string; bytes: Uint8Array };
export type Resource = { id: ResourceId; workspaceId: WorkspaceId; type: string };
export type Approval = "auto" | "manual";
export type Grant = {
  id: GrantId;
  appId: AppId;
  resourceId: ResourceId;
  binding: string;
  methods: string[];
  approval: Approval;
};
export type ActionState = "proposed" | "approved" | "denied" | "applying" | "applied" | "failed" | "unknown";
export type ActionDecision = "approve" | "deny" | "retry" | "drop";
export type Action = { id: ActionId; grantId: GrantId; method: string; args: JsonValue[]; state: ActionState };
export type ProcessInfo = { id: ProcessId; appId: AppId };
export type ProcessRecord = { id: ProcessId; appId: AppId; state: "running" | "stopped"; exitReason: string | null };
export type AuditKind =
  | "org.create"
  | "auth.sign_in"
  | "auth.sign_out"
  | "auth.refused"
  | "api_token.create"
  | "api_token.revoke"
  | "admin.resource_type"
  | "admin.agent_profile"
  | "admin.limit"
  | "admin.retention"
  | "admin.role"
  | "admin.audit_prune"
  | "workspace.create"
  | "bundle.upload"
  | "app.create"
  | "resource.create"
  | "grant.create"
  | "grant.revoke"
  | "action.transition"
  | "action.refused"
  | "process.start"
  | "process.stop"
  | "capability.effect.start"
  | "capability.call"
  | "app.publish"
  | "app.unpublish"
  | "app_session.create"
  | "app_session.end"
  | "app_access.refused"
  | "app_access.policy"
  | "app_access.link"
  | "app_access.unlink"
  | "chat_share.create"
  | "chat_share.revoke"
  | "chat_share.refused"
  | "blueprint_share.create"
  | "blueprint_share.revoke"
  | "blueprint_share.refused"
  | "blueprint_share.install"
  | "live_view.start"
  | "live_view.end"
  | "flow.create"
  | "flow.update"
  | "flow.enable"
  | "flow.disable"
  | "flow.run"
  | "flow.step"
  | "flow.retry"
  | "flow.schedule.skipped"
  | "flow.trigger.gap"
  | "flow.drop"
  | "flow.approve"
  | "flow.deny";
export type AuditEvent = {
  orgId: OrgId;
  sequence: number;
  at: string;
  kind: AuditKind;
  subjectId: string;
  actorId?: UserId | "anonymous" | "kernel" | "local-owner" | `flow:${string}`;
  /** Absent when the event has none, so the hash is the SHA-256 of the event without `hash`. */
  detail?: JsonValue;
  previousHash: string | null;
  hash: string;
};

export type AuditFilter = { actor?: string; kind?: string; since?: string; until?: string };
export type AuditCheckpoint = Pick<AuditEvent, "sequence" | "hash">;
export type Observation = { sequence: number; processId: ProcessId; grantId: GrantId; resourceId: ResourceId };
export type ObservationPage = { after?: number; limit?: number };

export interface StoreApi {
  createWorkspace(name: string): Workspace;
  listWorkspaces(): Workspace[];
  uploadBundle(entry: string, files: BundleFile[], workspaceId?: string): Bundle;
  createApp(name: string, workspaceId: string, bundleId: string, runtime: string): App;
  listApps(): App[];
  createResource(workspaceId: string, type: string): Resource;
  createGrant(appId: string, resourceId: string, binding: string, methods: string[], approval?: Approval): Grant;
  revokeGrant(grantId: string): Grant;
  listActions(workspaceId?: string): Action[];
  decideAction(id: string, decision: ActionDecision): Promise<Action>;
  listAudit(filter?: AuditFilter): AuditEvent[];
  auditCheckpoint(): AuditCheckpoint | null;
  verifyAudit(checkpoint?: AuditCheckpoint): { verified: number };
  listObservations(page?: ObservationPage): Observation[];
}

export type FlowInfo = {
  id: string;
  name: string;
  workspaceId: WorkspaceId;
  enabled: boolean;
  version: number;
};

export type FlowStepView = {
  id: string;
  nodeId: string;
  state: string;
  invocationId: string | null;
  attempts: string[];
  output: JsonValue | null;
  error: string | null;
  /** When a waiting delay ends. `null` for every other step. */
  until: string | null;
  /** What the owner decided on an approval. `null` until then, and for every other step. */
  decision: "approved" | "denied" | null;
};

export type FlowRunView = {
  id: string;
  flowId: string;
  version: number;
  state: string;
  input: JsonValue;
  steps: FlowStepView[];
};

export type FlowRunSummary = {
  id: string;
  flowId: string;
  version: number;
  state: string;
  createdAt: string;
};

/** What the owner does with a flow. These calls wait when a run is going. */
export interface FlowApi {
  flowCreate(workspaceId: string, name: string, spec: JsonValue): FlowInfo;
  flowUpdate(flowId: string, spec: JsonValue): FlowInfo;
  flowEnable(flowId: string, version?: number): Promise<FlowInfo>;
  flowDisable(flowId: string): FlowInfo;
  flowRun(flowId: string, input?: JsonValue): Promise<FlowRunView>;
  flowRuns(flowId: string): FlowRunSummary[];
  flowShow(runId: string): FlowRunView;
  flowRetry(runId: string): Promise<FlowRunView>;
  flowDrop(runId: string): FlowRunView;
  flowApprove(runId: string, stepId: string): Promise<FlowRunView>;
  flowDeny(runId: string, stepId: string): Promise<FlowRunView>;
}

/** What a person does with apps that run. These calls wait on a runtime driver. */
export interface ProcessApi {
  startApp(appId: string): Promise<ProcessInfo>;
  invoke(processId: string, method: string, args: JsonValue[]): Promise<JsonValue>;
  stopProcess(processId: string): Promise<ProcessInfo>;
}
