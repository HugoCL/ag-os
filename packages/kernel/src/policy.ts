import type { DatabaseSync } from "node:sqlite";
import type { OrgId, ProcessLimits } from "@ag-os/protocol";
import { DEFAULT_HOST_LIMITS, DEFAULT_LIMITS, StoreInputError } from "@ag-os/protocol";

const limits = {
  ...DEFAULT_LIMITS,
  workspaceProcesses: DEFAULT_HOST_LIMITS.workspaceProcesses,
  workspaceBundleBytes: DEFAULT_HOST_LIMITS.workspaceBundleBytes,
  /** Invocations that wait for one App, and the ones of them that come from one user or one flow. */
  appInvokeQueue: 32,
  appInvokeQueuePerActor: 4,
};
type Limit = keyof typeof limits;

const envNames: Record<Limit, string> = {
  memoryBytes: "AGOS_MAX_PROCESS_MEMORY_BYTES",
  cpus: "AGOS_MAX_PROCESS_CPUS",
  pids: "AGOS_MAX_PROCESS_PIDS",
  frameBytes: "AGOS_MAX_PROCESS_FRAME_BYTES",
  maxConcurrentCalls: "AGOS_MAX_PROCESS_CONCURRENT_CALLS",
  maxCallsPerSecond: "AGOS_MAX_PROCESS_CALLS_PER_SECOND",
  invokeMs: "AGOS_MAX_PROCESS_INVOKE_MS",
  stderrBytes: "AGOS_MAX_PROCESS_STDERR_BYTES",
  workspaceProcesses: "AGOS_MAX_WORKSPACE_PROCESSES",
  workspaceBundleBytes: "AGOS_MAX_WORKSPACE_BUNDLE_BYTES",
  appInvokeQueue: "AGOS_MAX_APP_INVOKE_QUEUE",
  appInvokeQueuePerActor: "AGOS_MAX_APP_INVOKE_QUEUE_PER_ACTOR",
};

const minimum = (key: Limit) => {
  switch (key) {
    case "memoryBytes":
      return 6 * 1024 * 1024;
    case "cpus":
      return 0.01;
    case "frameBytes":
      return 256;
    default:
      return 1;
  }
};
const valid = (key: Limit, value: number) =>
  Number.isFinite(value) && (key === "cpus" || Number.isSafeInteger(value)) && value >= minimum(key);

export function policyBounds(env: NodeJS.ProcessEnv = process.env) {
  const maximum = { ...limits };
  for (const key of Object.keys(limits) as Limit[]) {
    const value = Number(env[envNames[key]] ?? limits[key]);
    if (!valid(key, value) || value > limits[key]) throw new Error(`${envNames[key]} no es válido.`);
    maximum[key] = value;
  }
  const minRetentionDays = Number(env.AGOS_MIN_AUDIT_RETENTION_DAYS ?? 30);
  if (!Number.isSafeInteger(minRetentionDays) || minRetentionDays < 1 || minRetentionDays > 365_000) {
    throw new Error("AGOS_MIN_AUDIT_RETENTION_DAYS no es válido.");
  }
  return { maximum, minRetentionDays };
}

export class Policy {
  #db: DatabaseSync;
  #bounds: ReturnType<typeof policyBounds>;

  constructor(db: DatabaseSync, bounds: ReturnType<typeof policyBounds>) {
    this.#db = db;
    this.#bounds = { maximum: { ...bounds.maximum }, minRetentionDays: bounds.minRetentionDays };
  }

  #get(org: OrgId, key: string) {
    return this.#db.prepare("SELECT value FROM org_policy WHERE org_id = ? AND key = ?").get(org, key)?.value as
      | number
      | undefined;
  }

  #set(org: OrgId, key: string, value: number) {
    this.#db
      .prepare(`INSERT INTO org_policy (org_id, key, value) VALUES (?, ?, ?)
      ON CONFLICT (org_id, key) DO UPDATE SET value = excluded.value`)
      .run(org, key, value);
  }

  enabled(org: OrgId, type: string) {
    return this.#get(org, `resource:${type}`) !== 0;
  }

  setResource(org: OrgId, type: string, enabled: boolean) {
    this.#set(org, `resource:${type}`, Number(enabled));
  }

  disabledAgentProfiles(org: OrgId) {
    const rows = this.#db
      .prepare("SELECT substr(key, 7) AS id FROM org_policy WHERE org_id = ? AND key LIKE 'agent:%' AND value = 0")
      .all(org);
    return new Set(rows.map(({ id }) => id as string));
  }

  setAgentProfile(org: OrgId, id: string, enabled: boolean) {
    this.#set(org, `agent:${id}`, Number(enabled));
  }

  limit(org: OrgId, key: Limit) {
    const upper = this.#bounds.maximum[key];
    return Math.min(this.#get(org, key) ?? upper, upper);
  }

  processLimits(org: OrgId): ProcessLimits {
    const result = { ...DEFAULT_LIMITS };
    for (const key of Object.keys(result) as (keyof ProcessLimits)[]) result[key] = this.limit(org, key);
    return result;
  }

  setLimit(org: OrgId, key: unknown, value: unknown) {
    if (typeof key !== "string" || !Object.hasOwn(limits, key)) throw new StoreInputError("Límite no válido.");
    const name = key as Limit;
    if (typeof value !== "number" || !valid(name, value) || value > this.#bounds.maximum[name]) {
      throw new StoreInputError("El valor está fuera de los límites del entorno.");
    }
    this.#set(org, name, value);
    return { name, value };
  }

  retention(org: OrgId) {
    return Math.max(this.#get(org, "retentionDays") ?? 90, this.#bounds.minRetentionDays);
  }

  setRetention(org: OrgId, days: unknown) {
    if (
      typeof days !== "number" ||
      !Number.isSafeInteger(days) ||
      days < this.#bounds.minRetentionDays ||
      days > 365_000
    ) {
      throw new StoreInputError("Retención fuera de los límites del entorno.");
    }
    this.#set(org, "retentionDays", days);
    return { days };
  }
}
