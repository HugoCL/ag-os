import { createHash } from "node:crypto";
import { closeSync, openSync, readSync } from "node:fs";
import type { SourceRead } from "@ag-os/agent";
import type { Identity } from "@ag-os/protocol";
import type { ChatStore, ChatSummary } from "./chat-store.ts";
import { type ReadConnector, readConnector } from "./mcp-read.ts";
import type { SourceSelection } from "./source-rows.ts";

const maxPolicyBytes = 131_072;
const sourceId = /^[A-Za-z0-9_-]{1,64}$/;
const unavailable = "Fuente no disponible.";

type Grant = { orgId: string; workspaceId: string; userId: string };
export type Source = {
  id: string;
  label: string;
  endpoint: string;
  method: string;
  credentialEnv: string;
  grants: Grant[];
  disabled?: boolean;
};

export function parseSourceIds(value: unknown): string[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 2) return;
  if (!value.every((id): id is string => typeof id === "string" && sourceId.test(id))) return;
  if (new Set(value).size !== value.length) return;
  return value;
}

export type PolicySnapshot = { sources: readonly Source[]; credential(source: Source): string | undefined };

export function key(source: Source) {
  return createHash("sha256")
    .update(JSON.stringify([source.endpoint, source.method]))
    .digest("hex");
}

export function granted(
  snapshot: Pick<PolicySnapshot, "sources">,
  user: Pick<Identity, "orgId" | "id">,
  workspaceId: string,
) {
  return snapshot.sources.filter((source) =>
    source.grants.some(
      (grant) => grant.orgId === user.orgId && grant.workspaceId === workspaceId && grant.userId === user.id,
    ),
  );
}

export function enabled(credentials: Pick<PolicySnapshot, "credential">, source: Source) {
  return source.disabled ? undefined : credentials.credential(source);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isGrant(value: unknown): value is Grant {
  return (
    isRecord(value) &&
    ["orgId", "workspaceId", "userId"].every((field) => typeof value[field] === "string" && value[field].length > 0)
  );
}

function isSource(value: unknown): value is Source {
  if (!isRecord(value)) return false;
  const { id, label, endpoint, method, credentialEnv, grants, disabled } = value;
  const url = typeof endpoint === "string" && !/[?#]/u.test(endpoint) ? URL.parse(endpoint) : null;
  return (
    typeof id === "string" &&
    sourceId.test(id) &&
    typeof label === "string" &&
    label.trim().length > 0 &&
    label.length <= 80 &&
    label.isWellFormed() &&
    !/[\p{Cc}\p{Cf}]/u.test(label) &&
    url?.protocol === "https:" &&
    !url.username &&
    !url.password &&
    typeof method === "string" &&
    /^[A-Za-z0-9_.-]{1,80}$/u.test(method) &&
    typeof credentialEnv === "string" &&
    /^AGOS_MCP_CREDENTIAL_[A-Z0-9_]+$/u.test(credentialEnv) &&
    Array.isArray(grants) &&
    grants.every(isGrant) &&
    (disabled === undefined || typeof disabled === "boolean")
  );
}

export function sourcePolicy(env: NodeJS.ProcessEnv = process.env) {
  const path = env.AGOS_MCP_POLICY_FILE;
  if (!path) return;
  const readPolicy = (): Source[] => {
    try {
      const fd = openSync(path, "r");
      let raw: string;
      try {
        const bytes = Buffer.allocUnsafe(maxPolicyBytes + 1);
        const count = readSync(fd, bytes);
        if (count > maxPolicyBytes) throw new Error();
        raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, count));
      } finally {
        closeSync(fd);
      }
      const sources: unknown = JSON.parse(raw);
      if (!Array.isArray(sources) || sources.length > 100 || !sources.every(isSource)) throw new Error();
      if (new Set(sources.map(({ id }) => id)).size !== sources.length) throw new Error();
      return sources.map((source) => ({ ...source, endpoint: new URL(source.endpoint).href }));
    } catch {
      throw new Error("AGOS_MCP_POLICY_FILE no contiene una política de fuentes válida.");
    }
  };
  readPolicy();
  return {
    sources() {
      try {
        return readPolicy();
      } catch {
        return [];
      }
    },
    credential(source: Source) {
      const token = env[source.credentialEnv];
      return token && token.length <= 4096 && /^[A-Za-z0-9._~+/=-]+$/u.test(token) ? token : undefined;
    },
  };
}

export function policySnapshot(policy: ReturnType<typeof sourcePolicy>): PolicySnapshot {
  return policy
    ? { sources: policy.sources(), credential: (source) => policy.credential(source) }
    : { sources: [], credential: () => undefined };
}

export function createChatSources(
  chats: ChatStore,
  policy: ReturnType<typeof sourcePolicy>,
  read: ReadConnector = readConnector,
) {
  const credentials = { credential: (source: Source) => policy?.credential(source) };

  function grantedNow(user: Identity, workspaceId: string) {
    return chats.ownsWorkspace(user, workspaceId) ? granted(policySnapshot(policy), user, workspaceId) : [];
  }

  const enabledNow = (source: Source) => enabled(credentials, source);

  function authorizeReferences(user: Identity, workspaceId: string) {
    const keys = new Map(
      grantedNow(user, workspaceId)
        .filter(enabledNow)
        .map((source) => [source.id, key(source)]),
    );
    return (record: { sourceId: string; sourceKey: string }) => keys.get(record.sourceId) === record.sourceKey;
  }

  return {
    list(user: Identity, workspaceId: string) {
      return grantedNow(user, workspaceId)
        .filter(enabledNow)
        .map(({ id, label }) => ({ id, label }));
    },
    authorizeReferences,
    resolveSelection(user: Identity, chatId: string, selection: SourceSelection) {
      const record = chats.sourceExcerpt(user, selection.resultId);
      if (!record || record.chatId !== chatId || !record.rows) return;
      const { rows, sourceId, sourceKey, turnId } = record;
      if (!selection.rowIds.every((id) => id < rows.length) || !authorizeReferences(user, record.workspaceId)(record))
        return;
      return {
        provenance: { ...selection, sourceId, sourceKey, turnId },
        rows: selection.rowIds.map((id) => rows[id] as string),
      };
    },
    async readTurn(
      user: Identity,
      chat: ChatSummary,
      turnId: string,
      ids: string[],
      query: string,
      signal: AbortSignal,
      sessionActive: () => boolean,
    ): Promise<SourceRead[]> {
      if (!parseSourceIds(ids) || !query || query.length > 2_000 || !query.isWellFormed()) return [];
      const reads = await Promise.all(
        ids.map(async (id) => {
          const source = grantedNow(user, chat.workspaceId).find((candidate) => candidate.id === id);
          const label = source?.label;
          const failure = { error: label ? `${label}: ${unavailable}` : unavailable };
          if (!source || !policy) return { failure };
          const credential = enabledNow(source);
          if (!credential) return { failure };
          const sourceKey = key(source);
          const allowed = () => {
            if (signal.aborted || !sessionActive() || !chats.canReadSource(user, chat.id, turnId, id)) return false;
            const current = grantedNow(user, chat.workspaceId).find((candidate) => candidate.id === id);
            return !!current && key(current) === sourceKey && enabledNow(current) === credential;
          };
          if (!allowed()) return { failure };
          try {
            const result = await read({
              endpoint: source.endpoint,
              credential,
              method: source.method,
              query,
              signal,
              allowed,
            });
            return {
              failure,
              completed: {
                allowed,
                result: {
                  sourceId: id,
                  sourceKey,
                  credentialRef: source.credentialEnv,
                  label: source.label,
                  ...result,
                },
              },
            };
          } catch {
            return { failure };
          }
        }),
      );
      return reads.map(({ completed, failure }) => {
        if (!completed?.allowed()) return failure;
        const { result } = completed;
        const reference = chats.recordSource(user, chat.id, turnId, result);
        return reference ? { reference, excerpt: result.excerpt } : failure;
      });
    },
  };
}
