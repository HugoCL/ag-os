import type { OrgId, UserId } from "./ids.ts";
import type { AuditEvent, AuditFilter } from "./store-api.ts";

export const API_TOKEN = /^[A-Za-z0-9_-]{43}$/;
export const RPC_PATH = "/rpc";

export type Identity = { id: UserId; orgId: OrgId; email: string; role: "admin" | "member" };
export type ApiToken = { id: string; name: string; expiresAt: string };

export interface AdminApi {
  listAudit(filter?: AuditFilter): AuditEvent[];
  setResourceType(type: string, enabled: boolean): { type: string; enabled: boolean };
  setAgentProfile(id: string, enabled: boolean): { id: string; enabled: boolean };
  setLimit(name: string, value: number): { name: string; value: number };
  setRetention(days: number): { days: number };
  listUsers(): Identity[];
  setRole(id: string, role: Identity["role"]): Identity;
  pruneAudit(): { removed: number };
}

export interface IdentityApi {
  whoAmI(): Identity;
  admin(): AdminApi | null;
  createApiToken(name: string, lifetimeSeconds: number): ApiToken & { token: string };
  listApiTokens(): ApiToken[];
  revokeApiToken(id: string): ApiToken;
}
