import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { CallResult, JsonValue } from "@ag-os/protocol";
import { CHANGE_SET_LIMIT } from "./change-sets.ts";

export const SQL_WORKERS = 4;
export const SQL_TIMEOUT = 5_000;
export const SQL_RESULT_BYTES = 1024 * 1024 - 1024;
export const SQL_DATABASE_BYTES = 100 * 1024 * 1024;

export const sqlWriterLockPath = (path: string) => `${path}.writer-lock`;

export function fenceSqlWrites(path: string): void {
  const lockPath = sqlWriterLockPath(path);
  if (!existsSync(lockPath)) return;
  using db = new DatabaseSync(lockPath, { timeout: SQL_TIMEOUT });
  db.exec("BEGIN IMMEDIATE; ROLLBACK");
}

const MAX_QUEUED_PER_APP = 16;
const MAX_QUEUED_TOTAL = SQL_WORKERS * MAX_QUEUED_PER_APP;

export type SqlMode = "query" | "exec";
export type SqlRequest = { path: string; mode: SqlMode; args: JsonValue[] };
export type SqlOutcome = {
  result: CallResult;
  /** Absent for work that never started. Null means the worker died or the whole App was touched. */
  tables?: string[] | null | undefined;
  lost?: true | undefined;
};
type Job = { request: SqlRequest; finish: (outcome: SqlOutcome) => void };
type Slot = { child: ChildProcess; job?: Job; timer?: NodeJS.Timeout; failure?: CallResult };

const messages = {
  invalid_arguments: "Argumentos no válidos.",
  sql_denied: "Operación SQL no permitida.",
  sql_error: "No se pudo ejecutar la sentencia SQL.",
  sql_timeout: "Tiempo límite de SQL agotado.",
  sql_memory: "Límite de memoria de SQL alcanzado.",
  sql_quota: "Cuota de la base de datos alcanzada.",
  sql_result_limit: "Resultado SQL demasiado grande.",
  sql_busy: "No hay espacio en la cola de SQL.",
  sql_cancelled: "Se canceló la sentencia SQL antes de ejecutarla.",
  sql_worker: "El worker de SQL se detuvo.",
} as const;

type WorkerResult = ({ value: JsonValue } | { error: keyof typeof messages }) & { tables?: string[] | null };

const sqlError = (code: keyof typeof messages): CallResult => ({
  status: "error",
  code,
  message: messages[code],
});

export class SqlPool {
  #slots = new Set<Slot>();
  #busy = new Set<string>();
  #pending: Job[] = [];
  #closed = false;

  run(request: SqlRequest): Promise<SqlOutcome> {
    if (this.#closed) return Promise.resolve({ result: sqlError("sql_cancelled") });
    if (
      this.#pending.length >= MAX_QUEUED_TOTAL ||
      this.#pending.filter(({ request: queued }) => queued.path === request.path).length >= MAX_QUEUED_PER_APP
    ) {
      return Promise.resolve({ result: sqlError("sql_busy") });
    }
    return new Promise((finish) => {
      this.#pending.push({ request, finish });
      this.#drain();
    });
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const job of this.#pending.splice(0)) job.finish({ result: sqlError("sql_cancelled") });
    await Promise.all(
      [...this.#slots].map(
        ({ child }) =>
          new Promise<void>((resolve) => {
            child.once("close", resolve);
            child.kill("SIGKILL");
          }),
      ),
    );
  }

  #spawn(): Slot {
    const child = spawn(
      "/bin/sh",
      [
        "-c",
        'ulimit -c 0 && ulimit -d 262144 && exec "$@"',
        "sql-worker",
        process.execPath,
        "--jitless",
        fileURLToPath(new URL("./sqlite-worker.js", import.meta.url)),
        String(SQL_DATABASE_BYTES),
        String(SQL_RESULT_BYTES),
      ],
      { env: { ...process.env, NODE_OPTIONS: "" }, stdio: ["ignore", "ignore", "ignore", "ipc"] },
    );
    const slot: Slot = { child };
    this.#slots.add(slot);
    child.on("message", (message: { confirmOwner: true } | { result: WorkerResult; exit?: true }) => {
      if (slot.timer === undefined || slot.failure) return;
      if ("confirmOwner" in message) {
        child.send({ ownerConfirmed: true }, (error) => {
          if (error) child.kill("SIGKILL");
        });
        return;
      }
      const { result, exit } = message;
      const outcome: CallResult = "error" in result ? sqlError(result.error) : { status: "done", value: result.value };
      if (exit) {
        slot.failure = outcome;
        child.kill("SIGKILL");
        return;
      }
      this.#finish(slot, { result: outcome, tables: result.tables });
      this.#drain();
    });
    child.on("error", () => child.kill("SIGKILL"));
    child.on("close", () => {
      this.#slots.delete(slot);
      this.#finish(slot, { result: slot.failure ?? sqlError("sql_worker"), tables: null, lost: true });
      this.#drain();
    });
    return slot;
  }

  #finish(slot: Slot, outcome: SqlOutcome) {
    if (!slot.job) return;
    clearTimeout(slot.timer);
    this.#busy.delete(slot.job.request.path);
    slot.job.finish(outcome);
    delete slot.timer;
    delete slot.job;
  }

  #drain() {
    while (!this.#closed) {
      const index = this.#pending.findIndex(({ request }) => !this.#busy.has(request.path));
      if (index < 0) return;
      const slot =
        [...this.#slots].find(({ child, job }) => !job && child.connected) ??
        (this.#slots.size < SQL_WORKERS ? this.#spawn() : undefined);
      if (!slot) return;
      const [job] = this.#pending.splice(index, 1) as [Job];
      slot.job = job;
      this.#busy.add(job.request.path);
      slot.timer = setTimeout(() => {
        slot.failure ??= sqlError("sql_timeout");
        slot.child.kill("SIGKILL");
      }, SQL_TIMEOUT);
      slot.child.send(
        { ...job.request, lockPath: sqlWriterLockPath(job.request.path), changeSetLimit: CHANGE_SET_LIMIT },
        (error) => {
          if (error) slot.child.kill("SIGKILL");
        },
      );
    }
  }
}
