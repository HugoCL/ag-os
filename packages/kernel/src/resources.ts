import type { DatabaseSync, SQLTagStore } from "node:sqlite";
import type { JsonValue, OrgId } from "@ag-os/protocol";
import { GuestError } from "@ag-os/protocol";
import type { SqlMode } from "./sqlite.ts";

export const KV_MAX_VALUE_BYTES = 1024 * 1024;
export const KV_MAX_KEYS = 10_000;
const KV_MAX_KEY_BYTES = 1024;
/** Keeps one page of `list` well under the 1 MiB frame, whatever the keys. */
export const KV_LIST_PAGE_BYTES = 256 * 1024;

export type ResourceRef = { org: OrgId; id: string };

type ControlMethod = {
  kvChange: "key" | "resource";
  read?: true;
  write?: true;
  addsData?: boolean;
  discloses?: true;
  args(args: JsonValue[]): boolean;
  result(value: JsonValue): boolean;
  run(db: DatabaseSync, resource: ResourceRef, args: JsonValue[]): JsonValue;
};

type AppMethod = {
  addsData?: boolean;
  write?: true;
  discloses?: true;
  sql: SqlMode;
  args(args: JsonValue[]): boolean;
};
export type ResourceMethod = ControlMethod | AppMethod;
/** `perApp` marks a type whose grant addresses the calling App's own state, so two grants to one resource share no data. */
export type ResourceType = { perApp?: true; methods: Readonly<Record<string, ResourceMethod>> };

const isKey = (value: JsonValue | undefined): value is string =>
  typeof value === "string" && value.length > 0 && value.isWellFormed() && Buffer.byteLength(value) <= KV_MAX_KEY_BYTES;

const kvStatements = new WeakMap<DatabaseSync, SQLTagStore>();

function kvSql(db: DatabaseSync): SQLTagStore {
  let sql = kvStatements.get(db);
  if (!sql) {
    sql = db.createTagStore();
    kvStatements.set(db, sql);
  }
  return sql;
}

export const kv = {
  methods: {
    get: {
      kvChange: "key",
      read: true,
      args: (args) => args.length === 1 && isKey(args[0]),
      result: () => true,
      run(db, resource, [key]) {
        const row = db
          .prepare("SELECT value FROM kv_entry WHERE org_id = ? AND resource_id = ? AND key = ?")
          .get(resource.org, resource.id, key as string);
        return row ? (JSON.parse(row.value as string) as JsonValue) : null;
      },
    },
    put: {
      kvChange: "key",
      write: true,
      addsData: true,
      args: (args) => args.length === 2 && isKey(args[0]) && args[1] !== undefined,
      result: (value) => value === null,
      run(db, resource, [key, value]) {
        const text = JSON.stringify(value);
        if (Buffer.byteLength(text) > KV_MAX_VALUE_BYTES)
          throw new GuestError("limit_exceeded", "Valor demasiado grande.");
        const sql = kvSql(db);
        const exists = sql.get`SELECT 1 FROM kv_entry WHERE org_id = ${resource.org} AND resource_id = ${resource.id} AND key = ${key as string}`;
        if (!exists) {
          const count =
            sql.get`SELECT count(*) AS count FROM kv_entry WHERE org_id = ${resource.org} AND resource_id = ${resource.id}`
              ?.count as number;
          if (count >= KV_MAX_KEYS) throw new GuestError("limit_exceeded", "Límite de claves alcanzado.");
        }
        sql.run`INSERT INTO kv_entry (org_id, resource_id, key, value)
          VALUES (${resource.org}, ${resource.id}, ${key as string}, ${text})
          ON CONFLICT (org_id, resource_id, key) DO UPDATE SET value = excluded.value`;
        return null;
      },
    },
    delete: {
      kvChange: "key",
      write: true,
      discloses: true,
      args: (args) => args.length === 1 && isKey(args[0]),
      result: (value) => typeof value === "boolean",
      run(db, resource, [key]) {
        return (
          db
            .prepare("DELETE FROM kv_entry WHERE org_id = ? AND resource_id = ? AND key = ?")
            .run(resource.org, resource.id, key as string).changes > 0
        );
      },
    },
    /** `list()` or `list(after)` returns `{ keys, next }`; pass `next` back for the following page until it is null. */
    list: {
      kvChange: "resource",
      read: true,
      args: (args) => args.length === 0 || (args.length === 1 && isKey(args[0])),
      result: (value) =>
        typeof value === "object" &&
        value !== null &&
        !Array.isArray(value) &&
        Array.isArray(value.keys) &&
        value.keys.every((key) => typeof key === "string") &&
        (value.next === null || typeof value.next === "string"),
      run(db, resource, [after]) {
        const rows = db
          .prepare("SELECT key FROM kv_entry WHERE org_id = ? AND resource_id = ? AND key > ? ORDER BY key")
          .iterate(resource.org, resource.id, (after as string | undefined) ?? "");
        const keys: string[] = [];
        let bytes = 0;
        for (const row of rows) {
          const key = row.key as string;
          bytes += Buffer.byteLength(JSON.stringify(key)) + 1;
          if (bytes > KV_LIST_PAGE_BYTES) {
            rows.return?.();
            return { keys, next: keys.at(-1) ?? null };
          }
          keys.push(key);
        }
        return { keys, next: null };
      },
    },
  },
} satisfies ResourceType;

const sqlArgs = (args: JsonValue[]) =>
  typeof args[0] === "string" &&
  args[0].trim().length > 0 &&
  !args[0].includes("\0") &&
  (args.length === 1 || (args.length === 2 && Array.isArray(args[1])));

const sqlite: ResourceType = {
  perApp: true,
  methods: {
    query: { sql: "query", args: sqlArgs },
    exec: { addsData: true, sql: "exec", write: true, args: sqlArgs },
  },
};

export const RESOURCE_TYPES: Readonly<Record<string, ResourceType>> = { kv, sqlite };

export function resourceType(name: string): ResourceType | undefined {
  return Object.hasOwn(RESOURCE_TYPES, name) ? RESOURCE_TYPES[name] : undefined;
}
