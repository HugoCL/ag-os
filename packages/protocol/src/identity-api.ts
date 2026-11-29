import type { OrgId, UserId } from "./ids.ts";
import type { AuditEvent } from "./store-api.ts";

export const API_TOKEN = /^[A-Za-z0-9_-]{43}$/;
export const RPC_PATH = "/rpc";

export type Identity = { id: UserId; orgId: OrgId; email: string; role: "admin" | "member" };
export type ApiToken = { id: string; name: string; expiresAt: string };

export interface AdminApi {
  listAudit(): AuditEvent[];
}

export interface IdentityApi {
  whoAmI(): Identity;
  admin(): AdminApi | null;
  createApiToken(name: string, lifetimeSeconds: number): ApiToken & { token: string };
  listApiTokens(): ApiToken[];
  revokeApiToken(id: string): ApiToken;
}
