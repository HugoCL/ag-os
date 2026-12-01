import type { DatabaseSync } from "node:sqlite";
import type { AppId, OrgId } from "@ag-os/protocol";
import type { Audit } from "./audit.ts";
import { type ChangeHashes, type ChangeScope, meets } from "./change-sets.ts";
import { type ChangeWatch, dueSchedule, type FlowSpec, MINUTE_MS, type TriggerNode } from "./flow-spec.ts";
import { transaction } from "./migrations.ts";

export type AutomaticTrigger = Exclude<TriggerNode, { kind: "trigger.manual" }>;

/** The flow version a trigger acts on, and the workspace whose run room it needs. */
export type TriggeredFlow = { orgId: OrgId; id: string; workspaceId: string; version: number };

/** Why a trigger starts a run. A schedule names the UTC minute it fires. A change carries nothing else. */
export type TriggerSource = { kind: "change" } | { kind: "schedule"; at: number };

type ScannedFlow = TriggeredFlow & { kind: AutomaticTrigger["kind"]; cursor: number };

/** What the trigger clock needs from the flow service. It owns the run table, the room check and the one timer. */
export type TriggerHost = {
  /** True once the service has closed. A scan then does nothing. */
  closed(): boolean;
  hasRunRoom(flow: TriggeredFlow): boolean;
  /** Inserts the run and its steps in the caller's transaction and returns its id. */
  enqueue(flow: TriggeredFlow, spec: FlowSpec, input: string, now: number, source: TriggerSource): string;
  spec(orgId: OrgId, flowId: string, version: number): FlowSpec;
};

const heldKey = (flow: TriggeredFlow) => `${flow.orgId}\0${flow.id}\0${flow.version}`;

/**
 * The trigger clock of ADR 0020. A cursor per enabled flow version says how far a trigger has read. A schedule
 * cursor is a UTC minute and a change cursor is an audit sequence. Each scan starts runs and moves a cursor in one
 * transaction, so a restart or a failed write neither repeats a run nor loses one. It does not run a step.
 */
export class FlowTriggers {
  #db: DatabaseSync;
  #audit: Audit;
  #hashes: ChangeHashes;
  #now: () => number;
  #host: TriggerHost;
  /**
   * The turn of a schedule that the one-minute floor holds back while the kernel runs, by flow version. It is only
   * remembered while it is the single turn due, so a wait of one minute loses no turn. A restart forgets it, and
   * the downtime rule of the scan then applies. A turn at or before the cursor is stale.
   */
  #held = new Map<string, number>();

  constructor(db: DatabaseSync, audit: Audit, hashes: ChangeHashes, now: () => number, host: TriggerHost) {
    this.#db = db;
    this.#audit = audit;
    this.#hashes = hashes;
    this.#now = now;
    this.#host = host;
  }

  /** Sets the cursor of a version that was just enabled. A change trigger starts at the audit head. */
  reset(flow: { orgId: OrgId; id: string }, version: number, trigger: AutomaticTrigger, now: number): void {
    // An enabled version starts fresh, so no turn held for this flow can fire.
    const prefix = `${flow.orgId}\0${flow.id}\0`;
    for (const key of [...this.#held.keys()]) if (key.startsWith(prefix)) this.#held.delete(key);
    let cursor = this.#audit.head(flow.orgId);
    if (trigger.kind === "trigger.schedule") {
      const last = this.#db
        .prepare(
          "SELECT max(cursor) AS cursor FROM flow_trigger WHERE org_id = ? AND flow_id = ? AND kind = 'trigger.schedule'",
        )
        .get(flow.orgId, flow.id)?.cursor;
      cursor = Math.max(Math.floor(now / MINUTE_MS) * MINUTE_MS, typeof last === "number" ? last : -Infinity);
    }
    this.#db
      .prepare(
        `INSERT INTO flow_trigger (org_id, flow_id, version, kind, cursor) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (org_id, flow_id, version) DO UPDATE SET cursor = excluded.cursor`,
      )
      .run(flow.orgId, flow.id, version, trigger.kind, cursor);
  }

  /** Reads every enabled trigger that has something to look at. A read that throws leaves that cursor where it was. */
  scan(): void {
    if (this.#host.closed()) return;
    const now = this.#now();
    const minute = Math.floor(now / MINUTE_MS) * MINUTE_MS;
    const flows = this.#db
      .prepare(
        `SELECT f.org_id AS orgId, f.id, f.workspace_id AS workspaceId, t.version, t.kind, t.cursor
       FROM flow_trigger t
       JOIN flow f ON f.org_id = t.org_id AND f.id = t.flow_id AND f.enabled_version = t.version
       WHERE f.enabled = 1 AND (t.kind = 'trigger.change' OR t.cursor < ?)`,
      )
      .all(minute) as ScannedFlow[];
    for (const flow of flows) {
      // The held turns change only once the scan's transaction commits, so a rollback keeps the turn it held.
      this.#afterCommit = [];
      try {
        transaction(this.#db, () => {
          const current = this.#db
            .prepare(
              `SELECT f.last_scheduled_run_at AS lastScheduledRunAt FROM flow f JOIN flow_trigger t
               ON t.org_id = f.org_id AND t.flow_id = f.id AND t.version = f.enabled_version
               WHERE f.org_id = ? AND f.id = ? AND f.enabled = 1 AND t.version = ? AND t.cursor = ?`,
            )
            .get(flow.orgId, flow.id, flow.version, flow.cursor);
          if (!current) {
            const key = heldKey(flow);
            this.#afterCommit.push(() => this.#held.delete(key));
            return;
          }
          if (flow.kind === "trigger.change") this.#scanChanges(flow, now);
          else this.#scanSchedule(flow, now, minute, current.lastScheduledRunAt as number | null);
        });
        for (const apply of this.#afterCommit) apply();
      } finally {
        this.#afterCommit = [];
      }
    }
  }

  #afterCommit: Array<() => void> = [];

  #scanSchedule(flow: ScannedFlow, now: number, minute: number, lastScheduledRunAt: number | null): void {
    const spec = this.#host.spec(flow.orgId, flow.id, flow.version);
    const trigger = spec.nodes.find((node) => node.kind === "trigger.schedule");
    if (!trigger) throw new Error("Falta el disparador de horario.");
    const { count, latest } = dueSchedule(trigger.cron, flow.cursor, minute);
    if (latest !== undefined) {
      const room = this.#host.hasRunRoom(flow);
      const key = heldKey(flow);
      const held = this.#held.get(key);
      if (room && lastScheduledRunAt !== null && now - lastScheduledRunAt < MINUTE_MS) {
        if (count === 1 && (held === undefined || held <= flow.cursor)) {
          this.#afterCommit.push(() => this.#held.set(key, latest));
        }
        return;
      }
      if (room && held !== undefined && held > flow.cursor && held < latest) {
        // A turn that only the floor deferred keeps its own time. Later turns wait for their own scans.
        this.#host.enqueue(flow, spec, "null", now, { kind: "schedule", at: held });
        this.#db
          .prepare("UPDATE flow SET last_scheduled_run_at = ? WHERE org_id = ? AND id = ?")
          .run(now, flow.orgId, flow.id);
        this.#moveCursor(flow, held);
        return;
      }
      if (count > 1) {
        this.#audit.append(
          flow.orgId,
          "flow.schedule.skipped",
          flow.id,
          {
            version: flow.version,
            reason: "missed",
            count: count - 1,
            after: new Date(flow.cursor).toISOString(),
            before: new Date(latest).toISOString(),
          },
          "kernel",
        );
      }
      if (room) {
        this.#host.enqueue(flow, spec, "null", now, { kind: "schedule", at: latest });
        this.#db
          .prepare("UPDATE flow SET last_scheduled_run_at = ? WHERE org_id = ? AND id = ?")
          .run(now, flow.orgId, flow.id);
      } else {
        this.#audit.append(
          flow.orgId,
          "flow.schedule.skipped",
          flow.id,
          {
            version: flow.version,
            reason: "flow_busy",
            count: 1,
            scheduledAt: new Date(latest).toISOString(),
          },
          "kernel",
        );
      }
    }
    this.#moveCursor(flow, minute);
  }

  #scanChanges(flow: ScannedFlow, now: number): void {
    const head = this.#audit.head(flow.orgId);
    if (head <= flow.cursor) return;
    const pending = this.#db
      .prepare(
        `SELECT 1 FROM flow_run
       WHERE org_id = ? AND flow_id = ? AND change_pending = 1 AND state IN ('active', 'paused')`,
      )
      .get(flow.orgId, flow.id);
    if (pending) return;
    const spec = this.#host.spec(flow.orgId, flow.id, flow.version);
    const trigger = spec.nodes.find((node) => node.kind === "trigger.change");
    if (!trigger) throw new Error("Falta el disparador de cambios.");
    const watch = this.#scope(flow.orgId, trigger.watch);
    let count = 0;
    for (const write of this.#audit.dataWrites(flow.orgId, flow.cursor, head)) {
      if (meets(write, watch)) count++;
    }
    if (count > 0 && !this.#host.hasRunRoom(flow)) return;
    const anchor = this.#audit.prunedThrough(flow.orgId);
    if (flow.cursor < anchor) {
      this.#audit.append(
        flow.orgId,
        "flow.trigger.gap",
        flow.id,
        {
          version: flow.version,
          after: flow.cursor,
          retainedFrom: anchor + 1,
        },
        "kernel",
      );
    }
    if (count > 0) this.#host.enqueue(flow, spec, JSON.stringify({ count }), now, { kind: "change" });
    this.#moveCursor(flow, head);
  }

  #scope(orgId: OrgId, watch: ChangeWatch): ChangeScope {
    if (watch.kind === "kv") {
      return { orgId, entries: watch.keys.map((key) => this.#hashes.kvKey(orgId, watch.resourceId, key)) };
    }
    const appId = watch.appId as AppId;
    return { orgId, appId, entries: watch.tables.map((table) => this.#hashes.table(orgId, appId, table)) };
  }

  #moveCursor(flow: TriggeredFlow, cursor: number): void {
    const key = heldKey(flow);
    const held = this.#held.get(key);
    if (held !== undefined && held <= cursor) this.#afterCommit.push(() => this.#held.delete(key));
    this.#db
      .prepare("UPDATE flow_trigger SET cursor = ? WHERE org_id = ? AND flow_id = ? AND version = ?")
      .run(cursor, flow.orgId, flow.id, flow.version);
  }
}
