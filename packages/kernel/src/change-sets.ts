import { createHmac, createSecretKey, type KeyObject } from "node:crypto";
import type { AppId, OrgId } from "@ag-os/protocol";

export const CHANGE_SET_LIMIT = 1_000;

export type ChangeEntry =
  | { kind: "kv-key"; resourceId: string; hash: string }
  | { kind: "kv-resource"; resourceId: string }
  | { kind: "sqlite-table"; hash: string }
  | { kind: "app" };

export type ChangeSet = {
  readonly orgId: OrgId;
  readonly appId: AppId;
  readonly entries: readonly Readonly<ChangeEntry>[];
};

export type ChangeScope = Pick<ChangeSet, "orgId" | "entries"> & { appId?: AppId };

export function canonicalTable(name: string): string {
  const lower = name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  switch (lower) {
    case "sqlite_master":
    case "sqlite_temp_master":
    case "sqlite_temp_schema":
      return "sqlite_schema";
    default:
      return lower;
  }
}

export class ChangeHashes {
  #key: KeyObject;

  constructor(key: Uint8Array) {
    this.#key = createSecretKey(key);
  }

  #hash(kind: string, org: OrgId, scope: string, name: string): string {
    return createHmac("sha256", this.#key)
      .update(JSON.stringify([kind, org, scope, name]))
      .digest("hex");
  }

  kvKey(org: OrgId, resourceId: string, name: string): ChangeEntry {
    return { kind: "kv-key", resourceId, hash: this.#hash("kv", org, resourceId, name) };
  }

  table(org: OrgId, app: AppId, name: string): ChangeEntry {
    return { kind: "sqlite-table", hash: this.#hash("sqlite", org, app, canonicalTable(name)) };
  }
}

function kvResource(entry: ChangeEntry): string | undefined {
  return "resourceId" in entry ? entry.resourceId : undefined;
}

export function meets(write: ChangeSet, read: ChangeScope): boolean {
  if (write.orgId !== read.orgId) return false;
  if (
    write.appId === read.appId &&
    (write.entries.some(({ kind }) => kind === "app") || read.entries.some(({ kind }) => kind === "app"))
  )
    return true;
  return read.entries.some((r) =>
    write.entries.some((w) => {
      // A collapsed App read may have read any shared resource. Its grants may have changed since then.
      if (r.kind === "app") return kvResource(w) !== undefined;
      if (w.kind === "sqlite-table" && r.kind === "sqlite-table") {
        return write.appId === read.appId && w.hash === r.hash;
      }
      const resource = kvResource(r);
      return (
        resource !== undefined &&
        resource === kvResource(w) &&
        (w.kind !== "kv-key" || r.kind !== "kv-key" || w.hash === r.hash)
      );
    }),
  );
}

export class ChangeSetBuilder {
  #entries = new Map<string, ChangeEntry>();
  #resources = new Set<string>();
  #sealed?: ChangeSet;

  #org: OrgId;
  #app: AppId;

  constructor(org: OrgId, app: AppId) {
    this.#org = org;
    this.#app = app;
  }

  add(entry: ChangeEntry): void {
    if (this.#sealed || this.#entries.has("app")) return;
    const resource = kvResource(entry);
    if (resource !== undefined && this.#resources.has(resource)) return;
    if (entry.kind === "kv-resource") {
      this.#resources.add(entry.resourceId);
      for (const [id, previous] of this.#entries) {
        if (kvResource(previous) === entry.resourceId) this.#entries.delete(id);
      }
    }
    const key = "hash" in entry ? entry.hash : (resource ?? "app");
    this.#entries.set(key, Object.freeze(entry));
    if (entry.kind === "app") {
      this.#entries.clear();
      this.#entries.set("app", entry);
      this.#resources.clear();
    } else if (this.#entries.size > CHANGE_SET_LIMIT) {
      const oneResource =
        resource !== undefined && [...this.#entries.values()].every((item) => kvResource(item) === resource);
      this.add(oneResource ? { kind: "kv-resource", resourceId: resource } : { kind: "app" });
    }
  }

  seal(): ChangeSet {
    this.#sealed ??= Object.freeze({
      orgId: this.#org,
      appId: this.#app,
      entries: Object.freeze([...this.#entries.values()]),
    });
    return this.#sealed;
  }
}
