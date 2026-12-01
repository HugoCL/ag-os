import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  AppId,
  AuditEvent,
  FlowInfo,
  FlowRunSummary,
  FlowRunView,
  FlowStepView,
  Identity,
  JsonValue,
  OrgId,
} from "@ag-os/protocol";
import { parseJsonValue, StoreInputError } from "@ag-os/protocol";
import type { Audit } from "./audit.ts";
import type { ChangeHashes } from "./change-sets.ts";
import { applyGrowth, linkSourcedFlow, recordRequirements, requirementsOf } from "./data-requirements.ts";
import {
  chooseEdge,
  executionOrder,
  type FlowNode,
  type FlowSpec,
  flowLinks,
  invokable,
  isTrigger,
  MINUTE_MS,
  parseFlowSpec,
  resolveArguments,
} from "./flow-spec.ts";
import { FlowTriggers, type TriggerSource } from "./flow-triggers.ts";
import { type Scope, scopeOf } from "./identity-store.ts";
import type { FlowAttempt } from "./kernel.ts";
import { transaction } from "./migrations.ts";
import type { InvocationActor } from "./store.ts";

export const MAX_IN_FLIGHT = 10;
export const MAX_WAITING = 100;
export const MAX_OUTPUT_BYTES = 1024 * 1024;

/** The serialized JSON of a step output or a run input, measured the same way. */
export const exceedsOutputLimit = (text: string) => Buffer.byteLength(text) > MAX_OUTPUT_BYTES;
export const HISTORY_MS = 30 * 24 * 60 * 60 * 1000;
export const BUSY_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000] as const;
/** A save that failed, before or after the App ran. One second, doubling, and then 30. */
export const SAVE_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000] as const;
/** After that backoff, the terminal start-failure write keeps being retried at this steady interval. */
export const FAILURE_RETRY_MS = 30_000;
/** What a waiter hears when the kernel closes. */
export const KERNEL_STOPPING = "El kernel se está deteniendo.";
export const INPUT_TOO_LARGE = "La entrada del flujo supera 1 MiB.";

const stopping = () => new StoreInputError(KERNEL_STOPPING);

const isStopping = (error: unknown) => error instanceof StoreInputError && error.message === KERNEL_STOPPING;

export type StepState = "ready" | "started" | "waiting" | "skipped" | "done" | "failed" | "unknown";

const stepNext: Record<StepState, readonly StepState[]> = {
  ready: ["started", "done", "failed", "waiting", "skipped"],
  started: ["done", "failed", "unknown", "ready"],
  waiting: ["done", "failed"],
  unknown: ["ready", "failed"],
  skipped: [],
  done: [],
  failed: [],
};

/** The one reducer for a step. An illegal move throws, so a crash cannot invent a transition. */
export function transition(from: StepState, to: StepState): StepState {
  if (stepNext[from].includes(to)) return to;
  throw new StoreInputError("Transición de paso no permitida.");
}

/** The App answered. A write the kernel recorded as unknown wins over the App's own result. */
export function afterAnswer(unknownWrite: boolean, ok: boolean): StepState {
  if (unknownWrite) return "unknown";
  return ok ? "done" : "failed";
}

/** The App never answered. The effect marker is the only record that an effect may have committed. */
export function afterSilence(marked: boolean): StepState {
  return marked ? "unknown" : "failed";
}

/** A restart. An unmarked step is tried once. A marker, or a step already retried, waits for the owner. */
export function afterRestart(marked: boolean, retried: boolean): "ready" | "unknown" {
  return marked || retried ? "unknown" : "ready";
}

/** The delay before the next attempt, or `undefined` when this busy is the one after the 8 second backoff. */
export function busyDelay(waits: number): number | undefined {
  return BUSY_BACKOFF_MS[waits];
}

/** A database write that failed while a step was being recorded. The waiter hears this, not the driver's text. */
function saveFailure(error: unknown): StoreInputError {
  return error instanceof StoreInputError ? error : new StoreInputError("No se pudo guardar el paso.");
}

export type FlowRunner = (
  scope: Scope,
  appId: AppId,
  method: string,
  args: JsonValue[],
  actor: InvocationActor,
  onInvocation: (invocationId: string) => void,
) => Promise<FlowAttempt>;

type StepRow = {
  id: string;
  runId: string;
  nodeId: string;
  position: number;
  state: string;
  invocationId: string | null;
  attempts: string;
  effectMarker: number;
  restartRetried: number;
  busyWaits: number;
  notBefore: number;
  output: string | null;
  error: string | null;
};

/** A run that waits at a delay or an approval: a step of it is `waiting`. */
const PARKED = `EXISTS (SELECT 1 FROM flow_step w WHERE w.org_id = r.org_id AND w.run_id = r.id AND w.state = 'waiting')`;

type StepViewRow = {
  id: string;
  nodeId: string;
  state: string;
  invocationId: string | null;
  attempts: string;
  output: string | null;
  error: string | null;
  wakeAt: number | null;
  decision: "approved" | "denied" | null;
};

const unavailable = () => new StoreInputError("Ese flujo no está disponible.");
/** Every refusal of a proposal the person cannot reach says this, whether it is missing, another person's, or in another workspace. */
export const PROPOSAL_UNAVAILABLE = "Esa propuesta no está disponible.";
const proposalUnavailable = () => new StoreInputError(PROPOSAL_UNAVAILABLE);
/** The serialized FlowSpec of one proposal. The agent's tool has the same bound. */
export const MAX_PROPOSAL_BYTES = 32_768;
const MAX_PROPOSED_ARGUMENTS = 8;
const MAX_PROPOSED_EDGES = 100;
const isScalar = (value: JsonValue) => value === null || typeof value !== "object";

/**
 * The agent's tool limits that the full parser allows: no change trigger, scalar constants, at most 8 arguments a
 * step and 100 edges. Only `propose` holds them; the owner may go past them on the canvas before confirming.
 */
function assertProposable(spec: FlowSpec) {
  if (spec.edges.length > MAX_PROPOSED_EDGES) throw new StoreInputError("La propuesta tiene más de 100 aristas.");
  for (const node of spec.nodes) {
    if (node.kind === "trigger.change") {
      throw new StoreInputError("Una propuesta no puede usar un disparador de cambios.");
    }
    if (node.kind === "app.invoke" && node.arguments.length > MAX_PROPOSED_ARGUMENTS) {
      throw new StoreInputError("Un paso de la propuesta tiene más de 8 argumentos.");
    }
    const constants =
      node.kind === "app.invoke"
        ? node.arguments.flatMap((item) => ("constant" in item ? [item.constant] : []))
        : node.kind === "branch"
          ? node.cases.flatMap((item) => (item.value === undefined ? [] : [item.value]))
          : [];
    if (!constants.every(isScalar)) {
      throw new StoreInputError("Una constante de la propuesta debe ser texto, número, booleano o null.");
    }
  }
}
const notRunnable = () => new StoreInputError("El flujo está deshabilitado.");
const flowBusy = () => new StoreInputError("El workspace no admite otra ejecución (flow_busy).");
const TRIGGER_POLL_MS = 1_000;

const actorOf = (actor: string | null): AuditEvent["actorId"] =>
  actor === null ? "local-owner" : (actor as AuditEvent["actorId"]);

const nameFrom = (value: unknown) => {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > 256 ||
    !value.isWellFormed() ||
    value.includes("\0")
  ) {
    throw new StoreInputError("Nombre no válido.");
  }
  return value;
};

/** Sets the durable effect marker. The caller commits it in the same transaction as the effect. */
export function markFlowEffect(db: DatabaseSync, orgId: string, stepId: string): void {
  db.prepare("UPDATE flow_step SET effect_marker = 1 WHERE org_id = ? AND id = ? AND effect_marker = 0").run(
    orgId,
    stepId,
  );
}

/**
 * Flows, versions, runs, and the one step reducer. Versions are immutable. Links are recorded when a version is first
 * enabled and are never removed. The runner is the kernel's process registry.
 */
export class Flows {
  #db: DatabaseSync;
  #audit: Audit;
  #triggers: FlowTriggers;
  #now: () => number;
  #manual: boolean;
  #run: FlowRunner | undefined;
  /** Runs whose current step is in flight. A run has at most one. */
  #busy = new Set<string>();
  /** A save the scheduler gave up on. Only an owner already waiting receives it, and a pause drops it. */
  #failures = new Map<string, Error>();
  #waiters = new Map<
    string,
    Array<{ resolve: () => void; reject: (error: StoreInputError) => void; hearsFailure: boolean }>
  >();
  #timer: NodeJS.Timeout | undefined;
  #triggerTimer: NodeJS.Timeout | undefined;
  /** Consecutive background-pump read failures. Reset when a pump finishes. */
  #pumpFailures = 0;
  #pumpRetry: NodeJS.Timeout | undefined;
  #pumping = false;
  #closed = false;
  /**
   * Runs whose start could not be recorded and whose failure is still being recorded.
   * They stay out of the candidate set until that write lands, or the run pauses or is dropped.
   */
  #unstartable = new Set<string>();
  #retryCancels: Array<() => void> = [];
  /** Start-retry timers, keyed by run, so a pause or a drop can stop them. */
  #startAborts = new Map<string, Array<() => void>>();

  constructor(db: DatabaseSync, audit: Audit, hashes: ChangeHashes, now?: () => number) {
    this.#db = db;
    this.#audit = audit;
    this.#now = now ?? (() => Date.now());
    this.#manual = now !== undefined;
    this.#triggers = new FlowTriggers(db, audit, hashes, this.#now, {
      closed: () => this.#closed,
      hasRunRoom: (flow) => this.#hasRunRoom(flow),
      enqueue: (flow, spec, input, now, source) => this.#enqueue(flow, spec, input, now, source),
      spec: (orgId, flowId, version) => this.#spec(orgId, flowId, version),
    });
  }

  bind(run: FlowRunner) {
    this.#run = run;
  }

  /**
   * Startup and timers. A read failure is logged once and retried on the save backoff.
   * A timer that fires while a pump is waiting still scans, so one in-flight step does not hold the others.
   * Close cancels that retry. This promise does not reject outward.
   */
  pumpInBackground(): void {
    if (this.#closed) return;
    if (!this.#pumpRetry) {
      // A trigger scan that keeps failing must not starve the delays, so each has its own try.
      let failed = false;
      for (const work of [() => this.#triggers.scan(), () => this.#wakeDelays()]) {
        try {
          work();
        } catch (error) {
          if (!failed) this.#failPump(error);
          failed = true;
        }
      }
      if (!failed) this.#armTriggers();
    }
    if (this.#pumping) {
      try {
        this.#launch();
      } catch (error) {
        this.#failPump(error);
      }
      return;
    }
    this.#pumping = true;
    void this.#pumpSteps().then(
      () => {
        this.#pumping = false;
        if (!this.#pumpRetry) this.#pumpFailures = 0;
      },
      (error: unknown) => {
        this.#pumping = false;
        this.#failPump(error);
      },
    );
  }

  #failPump(error: unknown): void {
    if (this.#closed || isStopping(error)) return;
    const detail = error instanceof Error ? ` ${error.message}` : "";
    console.error(`No se pudo revisar las ejecuciones.${detail}`);
    const delay = SAVE_BACKOFF_MS[this.#pumpFailures] ?? FAILURE_RETRY_MS;
    this.#pumpFailures += 1;
    this.#armPumpRetry(delay);
  }

  #armTriggers(): void {
    if (this.#manual || this.#closed || this.#triggerTimer) return;
    const delay = TRIGGER_POLL_MS - (this.#now() % TRIGGER_POLL_MS);
    this.#triggerTimer = setTimeout(() => {
      this.#triggerTimer = undefined;
      this.pumpInBackground();
    }, delay).unref();
  }

  #armPumpRetry(ms: number): void {
    if (this.#closed) return;
    if (this.#pumpRetry) clearTimeout(this.#pumpRetry);
    this.#pumpRetry = setTimeout(() => {
      this.#pumpRetry = undefined;
      this.pumpInBackground();
    }, ms);
    this.#pumpRetry.unref();
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    if (this.#triggerTimer) clearTimeout(this.#triggerTimer);
    this.#triggerTimer = undefined;
    if (this.#pumpRetry) clearTimeout(this.#pumpRetry);
    this.#pumpRetry = undefined;
    const cancel = this.#retryCancels;
    this.#retryCancels = [];
    for (const stop of cancel) stop();
    const pending = [...this.#waiters.values()].flat();
    this.#waiters.clear();
    const error = stopping();
    for (const waiter of pending) waiter.reject(error);
  }

  /** Startup only. Reads the effect marker on each `started` step and never reads the audit log or invokes an App. */
  recover() {
    const rows = this.#db
      .prepare(
        `SELECT s.org_id AS orgId, s.id, s.run_id AS runId, s.effect_marker AS effectMarker,
                s.restart_retried AS restartRetried, r.state AS runState, r.workspace_id AS workspaceId
         FROM flow_step s
         JOIN flow_run r ON r.org_id = s.org_id AND r.id = s.run_id
         WHERE s.state = 'started' ORDER BY s.position`,
      )
      .all() as {
      orgId: string;
      id: string;
      runId: string;
      effectMarker: number;
      restartRetried: number;
      runState: string;
      workspaceId: string;
    }[];
    if (rows.length === 0) return;
    const freed = new Set<string>();
    transaction(this.#db, () => {
      for (const row of rows) {
        const to = afterRestart(row.effectMarker === 1, row.restartRetried === 1);
        transition("started", to);
        if (to === "ready") {
          this.#db
            .prepare("UPDATE flow_step SET state = 'ready', restart_retried = 1 WHERE org_id = ? AND id = ?")
            .run(row.orgId, row.id);
          continue;
        }
        this.#db.prepare("UPDATE flow_step SET state = 'unknown' WHERE org_id = ? AND id = ?").run(row.orgId, row.id);
        this.#db
          .prepare(
            `UPDATE flow_run SET state = 'blocked', updated_at = ? WHERE org_id = ? AND id = ?
             AND state NOT IN ('done', 'failed')`,
          )
          .run(this.#now(), row.orgId, row.runId);
        if (row.runState === "active") freed.add(`${row.orgId}\0${row.workspaceId}`);
      }
      for (const key of freed) {
        const split = key.indexOf("\0");
        this.#resume(key.slice(0, split), key.slice(split + 1));
      }
    });
  }

  prune() {
    const cutoff = this.#now() - HISTORY_MS;
    transaction(this.#db, () => {
      this.#db
        .prepare(
          `DELETE FROM flow_step WHERE (org_id, run_id) IN
             (SELECT org_id, id FROM flow_run WHERE state IN ('done', 'failed') AND updated_at < ?)`,
        )
        .run(cutoff);
      this.#db.prepare("DELETE FROM flow_run WHERE state IN ('done', 'failed') AND updated_at < ?").run(cutoff);
    });
  }

  create(scope: Scope, workspaceId: unknown, name: unknown, spec: unknown): FlowInfo {
    const owned = this.#workspace(scope, workspaceId);
    const parsed = this.#parseSpec(owned.org, owned.workspaceId, spec);
    const id = transaction(this.#db, () => this.#insertFlow(owned.org, owned.workspaceId, name, parsed, owned.actor));
    return this.#info(owned.org, id);
  }

  /** A new disabled flow with its first version. The caller holds the transaction. */
  #insertFlow(
    orgId: OrgId,
    workspaceId: string,
    name: unknown,
    spec: FlowSpec,
    actor: string | null,
    proposal?: string,
  ) {
    const id = randomUUID();
    const now = this.#now();
    this.#db
      .prepare(
        `INSERT INTO flow (org_id, id, workspace_id, name, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(orgId, id, workspaceId, nameFrom(name), now, now);
    this.#insertVersion(orgId, id, 1, spec, now);
    this.#audit.append(
      orgId,
      "flow.create",
      id,
      { name: nameFrom(name), version: 1, ...(proposal ? { proposal } : {}) },
      actorOf(actor),
    );
    return id;
  }

  /**
   * Stores the agent's FlowSpec as a proposal of the chat's owner. It creates, enables, and runs nothing. The spec is
   * parsed against the chat's workspace, so an App of another workspace is refused.
   */
  propose(user: Identity, chatId: unknown, spec: unknown): FlowProposal {
    if (typeof chatId !== "string") throw new StoreInputError("Chat no disponible.");
    return transaction(this.#db, () => {
      const chat = this.#db
        .prepare(
          `SELECT c.workspace_id AS workspaceId FROM chat c
           JOIN workspace w ON w.org_id = c.org_id AND w.id = c.workspace_id AND w.owner_id = c.owner_id
           WHERE c.org_id = ? AND c.owner_id = ? AND c.id = ?`,
        )
        .get(user.orgId, user.id, chatId) as { workspaceId: string } | undefined;
      if (!chat) throw new StoreInputError("Chat no disponible.");
      const parsed = this.#parseSpec(user.orgId, chat.workspaceId, spec);
      assertProposable(parsed);
      const text = JSON.stringify(parsed);
      if (Buffer.byteLength(text) > MAX_PROPOSAL_BYTES)
        throw new StoreInputError("La propuesta de flujo es demasiado grande.");
      const id = randomUUID();
      const now = this.#now();
      this.#db
        .prepare(
          `INSERT INTO flow_proposal (org_id, id, workspace_id, owner_id, chat_id, spec, state, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'proposed', ?, ?)`,
        )
        .run(user.orgId, id, chat.workspaceId, user.id, chatId, text, now, now);
      return this.proposal(user, id);
    });
  }

  /** The owner's proposals of one chat, oldest first. A read. */
  proposals(user: Identity, chatId: string): FlowProposalSummary[] {
    return this.#db
      .prepare(
        `SELECT p.id FROM flow_proposal p
         JOIN workspace w ON w.org_id = p.org_id AND w.id = p.workspace_id AND w.owner_id = p.owner_id
         WHERE p.org_id = ? AND p.owner_id = ? AND p.chat_id = ? ORDER BY p.created_at, p.id`,
      )
      .all(user.orgId, user.id, chatId)
      .map((row) => {
        const { id, state, flowId, spec } = this.proposal(user, row.id);
        const trigger = spec.nodes.find(isTrigger);
        return { id, state, flowId, steps: spec.nodes.length - 1, trigger: trigger?.kind ?? "trigger.manual" };
      });
  }

  /** One proposal of the owner, with whether its chat read a source. A read. */
  proposal(user: Identity, proposalId: unknown): FlowProposal {
    const row = this.#ownedProposal(user, proposalId);
    return {
      id: row.id,
      chatId: row.chatId,
      workspaceId: row.workspaceId,
      state: row.state,
      flowId: row.flowId,
      spec: JSON.parse(row.spec) as FlowSpec,
      sourced: requirementsOf(this.#db, user.orgId, { kind: "chat", id: row.chatId }).length > 0,
    };
  }

  /**
   * The owner confirms a proposal, edited or not. In one transaction this creates the flow disabled with that spec as
   * version 1, copies the chat's data requirements onto the flow, and marks the proposal confirmed. Enabling a version
   * later is the growth event, not this. A second confirm returns the same flow.
   */
  confirmProposal(user: Identity, proposalId: unknown, name: unknown, spec: unknown): FlowInfo {
    return transaction(this.#db, () => {
      const row = this.#ownedProposal(user, proposalId);
      if (row.state === "confirmed" && row.flowId) return this.#info(user.orgId, row.flowId);
      if (row.state === "cancelled") throw new StoreInputError("La propuesta ya no se puede confirmar.");
      const parsed = this.#parseSpec(user.orgId, row.workspaceId, spec);
      const flowId = this.#insertFlow(user.orgId, row.workspaceId, name, parsed, user.id, row.id);
      const requirements = requirementsOf(this.#db, user.orgId, { kind: "chat", id: row.chatId });
      recordRequirements(this.#db, user.orgId, { kind: "flow", id: flowId }, requirements);
      this.#db
        .prepare(
          "UPDATE flow_proposal SET state = 'confirmed', flow_id = ?, updated_at = ? WHERE org_id = ? AND id = ?",
        )
        .run(flowId, this.#now(), user.orgId, row.id);
      return this.#info(user.orgId, flowId);
    });
  }

  /** The owner drops a proposal. A confirmed one stays confirmed. */
  cancelProposal(user: Identity, proposalId: unknown): FlowProposal {
    return transaction(this.#db, () => {
      const row = this.#ownedProposal(user, proposalId);
      if (row.state === "confirmed") throw new StoreInputError("La propuesta ya se confirmó.");
      this.#db
        .prepare(
          "UPDATE flow_proposal SET state = 'cancelled', updated_at = ? WHERE org_id = ? AND id = ? AND state = 'proposed'",
        )
        .run(this.#now(), user.orgId, row.id);
      return this.proposal(user, row.id);
    });
  }

  #ownedProposal(user: Identity, proposalId: unknown) {
    if (typeof proposalId !== "string") throw proposalUnavailable();
    const row = this.#db
      .prepare(
        `SELECT p.id, p.chat_id AS chatId, p.workspace_id AS workspaceId, p.state, p.flow_id AS flowId, p.spec
         FROM flow_proposal p
         JOIN workspace w ON w.org_id = p.org_id AND w.id = p.workspace_id AND w.owner_id = p.owner_id
         WHERE p.org_id = ? AND p.id = ? AND p.owner_id = ?`,
      )
      .get(user.orgId, proposalId, user.id) as
      | {
          id: string;
          chatId: string;
          workspaceId: string;
          state: FlowProposal["state"];
          flowId: string | null;
          spec: string;
        }
      | undefined;
    if (!row) throw proposalUnavailable();
    return row;
  }

  update(scope: Scope, flowId: unknown, spec: unknown): FlowInfo {
    const flow = this.#ownedFlow(scope, flowId);
    const parsed = this.#parseSpec(flow.orgId, flow.workspaceId, spec);
    const now = this.#now();
    transaction(this.#db, () => {
      const version = this.#nextVersion(flow.orgId, flow.id);
      this.#insertVersion(flow.orgId, flow.id, version, parsed, now);
      this.#db.prepare("UPDATE flow SET updated_at = ? WHERE org_id = ? AND id = ?").run(now, flow.orgId, flow.id);
      this.#audit.append(flow.orgId, "flow.update", flow.id, { version }, actorOf(flow.actor));
    });
    return this.#info(flow.orgId, flow.id);
  }

  async enable(scope: Scope, flowId: unknown, version?: unknown): Promise<FlowInfo> {
    const flow = this.#ownedFlow(scope, flowId);
    const selected = this.#version(flow, version ?? this.#nextVersion(flow.orgId, flow.id) - 1);
    const parsed = this.#parseSpec(flow.orgId, flow.workspaceId, JSON.parse(selected.spec));
    const now = this.#now();
    const resumed = transaction(this.#db, () => {
      const links = flowLinks(parsed);
      if (links.length > 0) {
        applyGrowth(this.#db, flow.orgId, { kind: "flow-link", links }, () => {
          const appLink = this.#db.prepare(
            `INSERT INTO flow_link
               (org_id, upstream_app_id, downstream_app_id, flow_id, version, recorded_at)
             VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
          );
          const resourceLink = this.#db.prepare(
            `INSERT INTO flow_resource_link
               (org_id, upstream_resource_id, downstream_app_id, flow_id, version, recorded_at)
             VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
          );
          for (const link of links) {
            if ("upstreamAppId" in link) {
              appLink.run(flow.orgId, link.upstreamAppId, link.downstreamAppId, flow.id, selected.version, now);
            } else {
              resourceLink.run(
                flow.orgId,
                link.upstreamResourceId,
                link.downstreamAppId,
                flow.id,
                selected.version,
                now,
              );
            }
          }
        });
      }
      const invoked = parsed.nodes.flatMap((node) => (node.kind === "app.invoke" ? [node.appId] : []));
      linkSourcedFlow(this.#db, flow.orgId, flow.id, selected.version, invoked, now);
      this.#db
        .prepare("UPDATE flow SET enabled = 1, enabled_version = ?, updated_at = ? WHERE org_id = ? AND id = ?")
        .run(selected.version, now, flow.orgId, flow.id);
      this.#audit.append(flow.orgId, "flow.enable", flow.id, { version: selected.version }, actorOf(flow.actor));
      if (flow.enabled !== 1 || flow.enabledVersion !== selected.version) {
        const trigger = parsed.nodes.find(isTrigger);
        if (trigger && trigger.kind !== "trigger.manual") this.#triggers.reset(flow, selected.version, trigger, now);
      }
      return this.#resume(flow.orgId, flow.workspaceId);
    });
    await Promise.all(resumed.map((id) => this.#untilSettled(id)));
    if (this.#closed) throw stopping();
    return this.#info(flow.orgId, flow.id);
  }

  disable(scope: Scope, flowId: unknown): FlowInfo {
    const flow = this.#ownedFlow(scope, flowId);
    const now = this.#now();
    const paused = transaction(this.#db, () => {
      this.#db
        .prepare("UPDATE flow SET enabled = 0, updated_at = ? WHERE org_id = ? AND id = ?")
        .run(now, flow.orgId, flow.id);
      const rows = this.#db
        .prepare(
          `SELECT id FROM flow_run WHERE org_id = ? AND flow_id = ? AND state = 'active'
           AND NOT EXISTS (
             SELECT 1 FROM flow_step s WHERE s.org_id = flow_run.org_id AND s.run_id = flow_run.id AND s.state = 'started')`,
        )
        .all(flow.orgId, flow.id) as { id: string }[];
      this.#db
        .prepare(
          `UPDATE flow_run SET state = 'paused', updated_at = ? WHERE org_id = ? AND flow_id = ? AND state = 'active'
           AND NOT EXISTS (
             SELECT 1 FROM flow_step s WHERE s.org_id = flow_run.org_id AND s.run_id = flow_run.id AND s.state = 'started')`,
        )
        .run(now, flow.orgId, flow.id);
      this.#audit.append(flow.orgId, "flow.disable", flow.id, null, actorOf(flow.actor));
      this.#resume(flow.orgId, flow.workspaceId);
      return rows.map((row) => row.id);
    });
    for (const id of paused) this.#releaseStart(id);
    return this.#info(flow.orgId, flow.id);
  }

  async run(scope: Scope, flowId: unknown, input: unknown = null): Promise<FlowRunView> {
    const flow = this.#ownedFlow(scope, flowId);
    if (flow.enabled !== 1 || flow.enabledVersion === null) throw notRunnable();
    const parsedInput = parseJsonValue(input);
    if (!parsedInput.ok) throw new StoreInputError("La entrada del flujo no es JSON.");
    const inputText = JSON.stringify(parsedInput.value);
    if (exceedsOutputLimit(inputText)) throw new StoreInputError(INPUT_TOO_LARGE);
    const version = this.#version(flow, flow.enabledVersion);
    const spec = this.#parseSpec(flow.orgId, flow.workspaceId, JSON.parse(version.spec));
    if (!spec.nodes.some((node) => node.kind === "trigger.manual")) {
      throw new StoreInputError("El flujo no tiene un disparador manual.");
    }
    const now = this.#now();
    this.prune();
    const runId = transaction(this.#db, () => {
      if (this.#enabledNow(flow.orgId, flow.id) !== version.version) throw notRunnable();
      if (!this.#hasRunRoom(flow)) throw flowBusy();
      return this.#enqueue({ ...flow, version: version.version }, spec, inputText, now, {
        kind: "manual",
        actor: flow.actor,
      });
    });
    await this.#untilSettled(runId);
    return this.show(scope, runId);
  }

  #hasRunRoom(flow: FlowWorkspace): boolean {
    // Every unfinished run counts toward the waiting bound, including one still in flight. An admitted run can
    // then pause or wait without a second check, and the workspace cannot go past the bound.
    return (
      this.#count(flow.orgId, flow.workspaceId, "active") < MAX_IN_FLIGHT &&
      this.#count(flow.orgId, flow.workspaceId, "unfinished") < MAX_WAITING
    );
  }

  #enqueue(flow: RunFlow, spec: FlowSpec, input: string, now: number, source: RunSource): string {
    const id = randomUUID();
    this.#db
      .prepare(
        `INSERT INTO flow_run
         (org_id, id, flow_id, version, workspace_id, state, input, created_at, updated_at, scheduled_at, change_pending)
       VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
      )
      .run(
        flow.orgId,
        id,
        flow.id,
        flow.version,
        flow.workspaceId,
        input,
        now,
        now,
        source.kind === "schedule" ? source.at : null,
        Number(source.kind === "change"),
      );
    const insert = this.#db.prepare(
      `INSERT INTO flow_step (org_id, id, run_id, node_id, position, state) VALUES (?, ?, ?, ?, ?, 'ready')`,
    );
    for (const [position, nodeId] of executionOrder(spec).entries()) {
      insert.run(flow.orgId, randomUUID(), id, nodeId, position);
    }
    this.#audit.append(
      flow.orgId,
      "flow.run",
      id,
      { flowId: flow.id, version: flow.version },
      source.kind === "manual" ? actorOf(source.actor) : "kernel",
    );
    return id;
  }

  runs(scope: Scope, flowId: unknown): FlowRunSummary[] {
    const flow = this.#ownedFlow(scope, flowId);
    this.prune();
    return (
      this.#db
        .prepare(
          `SELECT id, flow_id AS flowId, version,
                  CASE WHEN state = 'active' AND ${PARKED} THEN 'waiting' ELSE state END AS state,
                  created_at AS createdAt
           FROM flow_run r WHERE org_id = ? AND flow_id = ? ORDER BY created_at DESC, id DESC`,
        )
        .all(flow.orgId, flow.id) as { id: string; flowId: string; version: number; state: string; createdAt: number }[]
    ).map((row) => ({ ...row, createdAt: new Date(row.createdAt).toISOString() }));
  }

  /** The owner's flows in one workspace, newest change first. A read: it changes nothing. */
  list(scope: Scope, workspaceId: unknown): FlowInfo[] {
    const owned = this.#workspace(scope, workspaceId);
    return this.#db
      .prepare("SELECT id FROM flow WHERE org_id = ? AND workspace_id = ? ORDER BY updated_at DESC, id")
      .all(owned.org, owned.workspaceId)
      .map((row) => this.#info(owned.org, row.id as string));
  }

  /** An owned flow and one saved version of it, the latest by default, with the latest version's number. A read. */
  read(
    scope: Scope,
    flowId: unknown,
    version?: unknown,
  ): { flow: FlowInfo; version: number; latest: number; spec: FlowSpec; sourced: boolean } {
    const flow = this.#ownedFlow(scope, flowId);
    const latest = this.#nextVersion(flow.orgId, flow.id) - 1;
    const selected = this.#version(flow, version ?? latest);
    return {
      flow: this.#info(flow.orgId, flow.id),
      version: selected.version,
      latest,
      spec: JSON.parse(selected.spec) as FlowSpec,
      sourced: requirementsOf(this.#db, flow.orgId, { kind: "flow", id: flow.id }).length > 0,
    };
  }

  show(scope: Scope, runId: unknown): FlowRunView {
    const run = this.#ownedRun(scope, runId);
    return this.#view(run);
  }

  async retry(scope: Scope, runId: unknown): Promise<FlowRunView> {
    const run = this.#ownedRun(scope, runId);
    const state = transaction(this.#db, () => {
      if (run.state !== "blocked") throw new StoreInputError("El paso no está en un estado desconocido.");
      const step = this.#stepWhere(run.orgId, run.id, "unknown");
      if (!step) throw new StoreInputError("El paso no está en un estado desconocido.");
      transition("unknown", "ready");
      this.#db
        .prepare(
          `UPDATE flow_step SET state = 'ready', effect_marker = 0, busy_waits = 0, not_before = 0, error = NULL
           WHERE org_id = ? AND id = ?`,
        )
        .run(run.orgId, step.id);
      const enabled = this.#enabledNow(run.orgId, run.flowId) !== null;
      const room = this.#count(run.orgId, run.workspaceId, "active") < MAX_IN_FLIGHT;
      const next = enabled && room ? "active" : "paused";
      this.#db
        .prepare("UPDATE flow_run SET state = ?, updated_at = ? WHERE org_id = ? AND id = ?")
        .run(next, this.#now(), run.orgId, run.id);
      this.#audit.append(
        run.orgId,
        "flow.retry",
        step.id,
        { flowId: run.flowId, runId: run.id, decision: "retry" },
        actorOf(run.actor),
      );
      return next;
    });
    if (state === "paused") this.#forgetFailure(run.id);
    await this.#untilSettled(run.id);
    return this.show(scope, run.id);
  }

  drop(scope: Scope, runId: unknown): FlowRunView {
    const run = this.#ownedRun(scope, runId);
    transaction(this.#db, () => {
      if (run.state === "paused") {
        const step = this.#stepWhere(run.orgId, run.id, "waiting") ?? this.#nextReady(run.orgId, run.id);
        if (!step) throw new StoreInputError("La ejecución no tiene un paso en espera.");
        transition(step.state as StepState, "failed");
        this.#failStep(run, step, "El dueño canceló la ejecución.");
        this.#audit.append(
          run.orgId,
          "flow.drop",
          step.id,
          { flowId: run.flowId, runId: run.id, decision: "drop" },
          actorOf(run.actor),
        );
        return;
      }
      if (run.state === "blocked") {
        const step = this.#stepWhere(run.orgId, run.id, "unknown");
        if (!step) throw new StoreInputError("La ejecución no tiene un paso en espera.");
        transition("unknown", "failed");
        this.#failStep(run, step, "El dueño canceló la ejecución.");
        this.#audit.append(
          run.orgId,
          "flow.drop",
          step.id,
          { flowId: run.flowId, runId: run.id, decision: "drop" },
          actorOf(run.actor),
        );
        return;
      }
      throw new StoreInputError("La ejecución no está en pausa ni esperando una decisión.");
    });
    this.#releaseStart(run.id);
    return this.show(scope, run.id);
  }

  async approve(scope: Scope, runId: unknown, stepId: unknown): Promise<FlowRunView> {
    return this.#decide(scope, runId, stepId, "approved");
  }

  async deny(scope: Scope, runId: unknown, stepId: unknown): Promise<FlowRunView> {
    return this.#decide(scope, runId, stepId, "denied");
  }

  /**
   * The owner's decision on one approval. The compare-and-swap names that run and that step while it is `waiting`
   * and the node is an approval, so a retry of an earlier step cannot decide the next one. A step that is no longer
   * waiting is refused the same way every time.
   */
  async #decide(scope: Scope, runId: unknown, stepId: unknown, decision: "approved" | "denied"): Promise<FlowRunView> {
    if (this.#closed) throw stopping();
    const run = this.#ownedRun(scope, runId);
    const refused = () => new StoreInputError("Ese paso no espera una aprobación.");
    if (typeof stepId !== "string") throw refused();
    transaction(this.#db, () => {
      const state = this.#runState(run.orgId, run.id);
      const step = this.#step(run.orgId, stepId);
      const node = step && this.#spec(run.orgId, run.flowId, run.version).nodes.find((item) => item.id === step.nodeId);
      if (
        !step ||
        step.runId !== run.id ||
        step.state !== "waiting" ||
        node?.kind !== "approval" ||
        (state !== "active" && state !== "paused")
      ) {
        throw refused();
      }
      const to = decision === "approved" ? "done" : "failed";
      transition("waiting", to);
      const result = this.#db
        .prepare(
          `UPDATE flow_step SET state = ?, error = ?, decision = ?, decided_by = ?, decided_at = ?
           WHERE org_id = ? AND run_id = ? AND id = ? AND state = 'waiting'`,
        )
        .run(
          to,
          decision === "denied" ? "El dueño rechazó la aprobación." : null,
          decision,
          run.actor ?? "local-owner",
          this.#now(),
          run.orgId,
          run.id,
          step.id,
        );
      if (Number(result.changes) !== 1) throw refused();
      const job = this.#jobFrom(run);
      this.#audit.append(
        run.orgId,
        decision === "approved" ? "flow.approve" : "flow.deny",
        step.id,
        { flowId: run.flowId, runId: run.id, decision },
        actorOf(run.actor),
      );
      this.#record(job, step, to);
      if (to === "done") this.#release(job);
      else this.#failRunState(job);
    });
    await this.#untilSettled(run.id);
    return this.show(scope, run.id);
  }

  /**
   * Wakes each delay whose time has come, one transaction per step. A failed write is reported once for the scan
   * and retried on the pump backoff. The scan continues, so that failure cannot starve a later due delay.
   */
  #wakeDelays(): void {
    if (this.#closed) return;
    const due = this.#db
      .prepare(
        `SELECT s.org_id AS orgId, s.id AS stepId FROM flow_step s
         JOIN flow_run r ON r.org_id = s.org_id AND r.id = s.run_id
         JOIN flow f ON f.org_id = r.org_id AND f.id = r.flow_id
         WHERE s.state = 'waiting' AND s.wake_at IS NOT NULL AND s.wake_at <= ? AND r.state = 'active' AND f.enabled = 1
         ORDER BY s.wake_at, s.id`,
      )
      .all(this.#now()) as { orgId: string; stepId: string }[];
    let failed = false;
    for (const row of due) {
      if (this.#closed) return;
      try {
        transaction(this.#db, () => this.#wakeOne(row.orgId, row.stepId));
      } catch (error) {
        if (!failed) this.#failPump(error);
        failed = true;
      }
    }
  }

  /** Ends one delay. It reads the run again, so a pause, a disable, or another scan since the list is honored. */
  #wakeOne(orgId: string, stepId: string): void {
    const row = this.#db
      .prepare(
        `SELECT s.id, s.run_id AS runId, s.node_id AS nodeId, s.invocation_id AS invocationId,
                r.flow_id AS flowId, r.version, r.workspace_id AS workspaceId, r.input,
                r.state AS runState, f.enabled
         FROM flow_step s
         JOIN flow_run r ON r.org_id = s.org_id AND r.id = s.run_id
         JOIN flow f ON f.org_id = r.org_id AND f.id = r.flow_id
         WHERE s.org_id = ? AND s.id = ?`,
      )
      .get(orgId, stepId) as (Job & StepRow & { runState: string }) | undefined;
    if (row?.runState !== "active" || row.enabled !== 1) return;
    transition("waiting", "done");
    const result = this.#db
      .prepare(
        `UPDATE flow_step SET state = 'done' WHERE org_id = ? AND id = ?
         AND state = 'waiting' AND wake_at IS NOT NULL AND wake_at <= ?`,
      )
      .run(orgId, stepId, this.#now());
    if (Number(result.changes) !== 1) return;
    const job: Job = { ...row, orgId, stepId: row.id, notBefore: 0 };
    this.#record(job, row, "done");
    this.#release(job);
  }

  /**
   * A waiting step ended well. The run is in flight again, so when the workspace already runs ten it waits its turn
   * paused, and `#resume` starts it when a slot frees. The next step is admitted only by `#plan`, which checks the flow.
   */
  #release(job: Job): void {
    this.#advance(job);
    if (this.#runState(job.orgId, job.runId) !== "active") return;
    if (this.#count(job.orgId, job.workspaceId, "active") <= MAX_IN_FLIGHT) return;
    this.#db
      .prepare("UPDATE flow_run SET state = 'paused', updated_at = ? WHERE org_id = ? AND id = ? AND state = 'active'")
      .run(this.#now(), job.orgId, job.runId);
  }

  /** Runs every due step that is not already in flight, and waits for the runs this call started. */
  async pump(): Promise<void> {
    this.#triggers.scan();
    this.#wakeDelays();
    return this.#pumpSteps();
  }

  async #pumpSteps(): Promise<void> {
    const watched = new Set<string>();
    for (;;) {
      if (this.#closed) throw stopping();
      for (const id of this.#launch()) watched.add(id);
      const live = [...watched].filter((id) => !this.#settled(id));
      if (live.length === 0) return;
      await new Promise<void>((resolve, reject) => {
        if (this.#closed) {
          reject(stopping());
          return;
        }
        const cancel = live.map((id) => this.#listen(id, resolve, reject));
        if (this.#closed) {
          for (const drop of cancel) drop();
          reject(stopping());
          return;
        }
        if (live.every((id) => this.#settled(id))) {
          for (const drop of cancel) drop();
          resolve();
        }
      });
    }
  }

  /** Waits until this run has no invocation in flight and no step that can run now. */
  async #untilSettled(runId: string): Promise<void> {
    for (;;) {
      if (this.#closed) throw stopping();
      this.#launch();
      const failure = this.#failures.get(runId);
      if (failure) {
        this.#failures.delete(runId);
        throw failure;
      }
      if (this.#settled(runId)) return;
      await new Promise<void>((resolve, reject) => {
        if (this.#closed) {
          reject(stopping());
          return;
        }
        const cancel = this.#listen(runId, resolve, reject, true);
        if (this.#closed) {
          cancel();
          reject(stopping());
          return;
        }
        if (this.#settled(runId)) {
          cancel();
          resolve();
        }
      });
    }
  }

  #listen(
    runId: string,
    resolve: () => void,
    reject: (error: StoreInputError) => void,
    hearsFailure = false,
  ): () => void {
    const entry = { resolve, reject, hearsFailure };
    const list = this.#waiters.get(runId) ?? [];
    list.push(entry);
    this.#waiters.set(runId, list);
    return () => {
      const current = this.#waiters.get(runId);
      if (!current) return;
      const next = current.filter((item) => item !== entry);
      if (next.length === 0) this.#waiters.delete(runId);
      else this.#waiters.set(runId, next);
    };
  }

  #wake(runId: string) {
    const list = this.#waiters.get(runId);
    this.#waiters.delete(runId);
    for (const waiter of list ?? []) waiter.resolve();
  }

  #settled(runId: string): boolean {
    if (this.#closed) throw stopping();
    return !this.#busy.has(runId) && !this.#hasDueStep(runId);
  }

  /** A step the scheduler would start now. The same check gates launching and settling a waiter. */
  #due(job: Job, now: number): boolean {
    return !this.#closed && !this.#unstartable.has(job.runId) && job.enabled === 1 && job.notBefore <= now;
  }

  #hasDueStep(runId: string): boolean {
    const now = this.#now();
    return this.#candidates().some((job) => job.runId === runId && this.#due(job, now));
  }

  /**
   * Starts the first unfinished step of each active run whose time has come, one step per run. A later step of a run
   * is not eligible while an earlier one is unfinished, including while that earlier step is backing off.
   */
  #launch(): string[] {
    if (this.#closed) return [];
    const started: string[] = [];
    const now = this.#now();
    let earliest: number | undefined;
    for (;;) {
      let paused = false;
      for (const job of this.#candidates()) {
        if (this.#busy.has(job.runId)) continue;
        if (!this.#due(job, now)) {
          if (!this.#unstartable.has(job.runId) && job.enabled !== 1) {
            try {
              this.#pause(job);
              paused = true;
            } catch (error) {
              this.#schedulePause(job, error);
            }
          } else if (!this.#unstartable.has(job.runId) && job.notBefore > now) {
            earliest = earliest === undefined ? job.notBefore : Math.min(earliest, job.notBefore);
          }
          continue;
        }
        this.#busy.add(job.runId);
        started.push(job.runId);
        void this.#execute(job)
          .catch((error: unknown) => {
            const waiting = this.#waiters.get(job.runId) ?? [];
            if (waiting.some((waiter) => waiter.hearsFailure)) this.#failures.set(job.runId, saveFailure(error));
          })
          .finally(() => {
            this.#releaseBusy(job.runId);
            try {
              this.#launch();
            } catch (error) {
              // A refused pause is already retried on the save backoff. A failed read goes to the pump's retry, so a
              // run that backed off still gets its timer. Waking must still happen.
              this.#failPump(error);
            } finally {
              this.#wake(job.runId);
            }
          });
      }
      if (!paused) break;
    }
    if (earliest !== undefined) this.#arm(earliest - now);
    else if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    return started;
  }

  #arm(ms: number) {
    if (this.#manual) return;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = setTimeout(
      () => {
        this.#timer = undefined;
        this.pumpInBackground();
      },
      Math.max(0, ms),
    );
    this.#timer.unref();
  }

  async #execute(job: Job) {
    const plan = await this.#claim(job);
    if (!plan || this.#closed) return;
    const runner = this.#run;
    if (!runner) throw new StoreInputError("El kernel no está listo para ejecutar el flujo.");
    const actor: InvocationActor = {
      kind: "flow",
      flowId: job.flowId,
      version: job.version,
      runId: job.runId,
      stepId: plan.stepId,
    };
    let attempt: FlowAttempt;
    try {
      attempt = await runner(this.#scope(job.orgId, job.workspaceId), plan.appId, plan.method, plan.args, actor, (id) =>
        this.#note(job.orgId, plan.stepId, id),
      );
    } catch {
      attempt = { status: "silent", unknownWrite: false, invocationId: "" };
    }
    // A stop is a crash. Leave the started row and its marker for recovery, and do not touch the store.
    if (this.#closed) return;
    await this.#saveResult(job, plan.stepId, attempt);
  }

  /**
   * Plans the step and records `started`. A failed write rolls back, so the step stays `ready` and nothing ran.
   * The run stays in flight during the save backoff, so this cycle does not pick the step again. When the attempts
   * run out, the waiter gets the error and the failure write keeps being retried. The App is not invoked.
   */
  async #claim(job: Job) {
    for (let attempt = 0; ; attempt++) {
      if (this.#closed) return;
      try {
        const plan = transaction(this.#db, () => this.#plan(job));
        if (!plan) return;
        const claimed = this.#durable(() => {
          if (this.#state(job.orgId, plan.stepId) !== "ready") return false;
          if (this.#runState(job.orgId, job.runId) !== "active") return false;
          transition("ready", "started");
          this.#db
            .prepare("UPDATE flow_step SET state = 'started' WHERE org_id = ? AND id = ?")
            .run(job.orgId, plan.stepId);
          return true;
        });
        if (!claimed) return;
        return plan;
      } catch (error) {
        if (this.#closed) return;
        if (SAVE_BACKOFF_MS[attempt] === undefined) {
          const outcome = this.#writeStartFailure(job, error);
          if (outcome === "retry") void this.#retryStartFailure(job, error);
          if (outcome === "aborted" || this.#closed) return;
          throw saveFailure(error);
        }
        const outcome = await this.#waitOrGiveUp(attempt, error, job.runId);
        if (outcome === "aborted") return;
      }
    }
  }

  /**
   * Saves a result the App already produced. The attempt stays in memory and only this save is retried, so the App
   * is not invoked again. When the attempts run out, leave the `started` row and the marker for recovery on restart.
   */
  async #saveResult(job: Job, stepId: string, attempt: FlowAttempt) {
    for (let index = 0; ; index++) {
      if (this.#closed) return;
      try {
        this.#settle(job, stepId, attempt);
        return;
      } catch (error) {
        if (this.#closed) return;
        if ((await this.#waitOrGiveUp(index, error)) === "aborted") return;
      }
    }
  }

  /**
   * Records `failed` for a start that never committed. The App is not invoked. A refused write leaves the run
   * unstartable so its slot stays taken, and the retry continues outside the waiter.
   */
  #writeStartFailure(job: Job, error: unknown): "saved" | "aborted" | "retry" {
    if (this.#closed) return "aborted";
    const message = saveFailure(error).message;
    try {
      const outcome = transaction(this.#db, () => {
        const step = this.#step(job.orgId, job.stepId);
        if (step?.state !== "ready") return "gone" as const;
        if (this.#runState(job.orgId, job.runId) !== "active") return "inactive" as const;
        this.#failRun(job, step, message);
        return "saved" as const;
      });
      this.#unstartable.delete(job.runId);
      switch (outcome) {
        case "saved":
          return "saved";
        case "gone":
        case "inactive":
          return "aborted";
        default: {
          const unreachable: never = outcome;
          throw unreachable;
        }
      }
    } catch {
      this.#unstartable.add(job.runId);
      return "retry";
    }
  }

  /** Keeps recording the start failure after the waiter has left, until the write lands, the run stops, or shutdown. */
  async #retryStartFailure(job: Job, error: unknown): Promise<void> {
    for (let index = 0; ; index++) {
      const delay = SAVE_BACKOFF_MS[index] ?? FAILURE_RETRY_MS;
      if (await this.#delay(delay, job.runId)) {
        this.#unstartable.delete(job.runId);
        return;
      }
      const outcome = this.#writeStartFailure(job, error);
      if (outcome === "saved") {
        // The launch retries a refused pause. A candidate read that fails here is retried by the pump.
        this.pumpInBackground();
        return;
      }
      if (outcome === "aborted" || this.#closed) return;
    }
  }

  async #waitOrGiveUp(index: number, error: unknown, runId?: string): Promise<"retry" | "aborted"> {
    if (this.#closed) return "aborted";
    const delay = SAVE_BACKOFF_MS[index];
    if (delay === undefined) throw saveFailure(error);
    if (await this.#delay(delay, runId)) return "aborted";
    if (this.#closed) return "aborted";
    return "retry";
  }

  /** Waits out a save retry. Closing, pausing, or dropping resolves `true` and leaves the step. */
  #delay(ms: number, runId?: string): Promise<boolean> {
    if (this.#closed) return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      let abort: (() => void) | undefined;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        this.#retryCancels = this.#retryCancels.filter((item) => item !== cancel);
        if (runId !== undefined && abort) this.#forgetAbort(runId, abort);
        clearTimeout(timer);
        fn();
      };
      const cancel = () => finish(() => resolve(true));
      abort = cancel;
      timer = setTimeout(() => {
        finish(() => resolve(this.#closed));
      }, ms);
      timer.unref();
      this.#retryCancels.push(cancel);
      if (runId !== undefined) {
        const list = this.#startAborts.get(runId) ?? [];
        list.push(abort);
        this.#startAborts.set(runId, list);
      }
    });
  }

  #forgetAbort(runId: string, abort: () => void) {
    const list = this.#startAborts.get(runId);
    if (!list) return;
    const next = list.filter((item) => item !== abort);
    if (next.length === 0) this.#startAborts.delete(runId);
    else this.#startAborts.set(runId, next);
  }

  #releaseBusy(runId: string) {
    this.#busy.delete(runId);
  }

  #forgetFailure(runId: string) {
    this.#failures.delete(runId);
  }

  /** Drops a start retry and the held-out mark so a later resume is scheduled normally. */
  #releaseStart(runId: string) {
    this.#forgetFailure(runId);
    this.#unstartable.delete(runId);
    const aborts = this.#startAborts.get(runId) ?? [];
    this.#startAborts.delete(runId);
    for (const abort of aborts) abort();
  }

  #plan(job: Job): { stepId: string; appId: AppId; method: string; args: JsonValue[] } | undefined {
    const step = this.#step(job.orgId, job.stepId);
    if (step?.state !== "ready") return;
    if (this.#enabledNow(job.orgId, job.flowId) === null) {
      this.#pause(job);
      return;
    }
    const spec = this.#spec(job.orgId, job.flowId, job.version);
    const node = spec.nodes.find((item) => item.id === step.nodeId);
    if (!node) {
      this.#failRun(job, step, "El paso ya no está en el flujo.");
      return;
    }
    if (!isTrigger(node) && !this.#reached(job, spec, node)) {
      transition("ready", "skipped");
      this.#save(job, step, "skipped", null, null);
      this.#advance(job);
      return;
    }
    if (isTrigger(node)) {
      const text = JSON.stringify(JSON.parse(job.input) as JsonValue);
      if (exceedsOutputLimit(text)) {
        transition("ready", "failed");
        this.#save(job, step, "failed", "El resultado del paso supera 1 MiB.", null);
        this.#failRunState(job);
        return;
      }
      transition("ready", "done");
      this.#save(job, step, "done", null, text);
      if (node.kind === "trigger.change") {
        // The trigger moved its cursor when it enqueued this run, so the run no longer holds back the next one.
        this.#db
          .prepare("UPDATE flow_run SET change_pending = 0 WHERE org_id = ? AND id = ?")
          .run(job.orgId, job.runId);
      }
      this.#advance(job);
      return;
    }
    if (node.kind === "branch") {
      const edge = chooseEdge(node, JSON.parse(job.input) as JsonValue, this.#outputs(job)) ?? null;
      transition("ready", "done");
      this.#save(job, step, "done", null, JSON.stringify({ edge }));
      this.#advance(job);
      return;
    }
    if (node.kind === "delay" || node.kind === "approval") {
      this.#wait(job, step, node);
      return;
    }
    const invoke = invokable(node);
    const args = resolveArguments(invoke, JSON.parse(job.input) as JsonValue, this.#outputs(job));
    if (!args) {
      transition("ready", "failed");
      this.#save(job, step, "failed", "No se encontró el valor de un argumento.", null);
      this.#failRunState(job);
      return;
    }
    return { stepId: step.id, appId: invoke.appId as AppId, method: invoke.method, args };
  }

  /** A step runs when an edge into it is active: its source is done and, from a branch, is the edge that it picked. */
  #reached(job: Job, spec: FlowSpec, node: FlowNode): boolean {
    const parents = spec.edges.filter((edge) => edge.to === node.id).map((edge) => edge.from);
    if (parents.length === 0) return true;
    const states = new Map(
      this.#db
        .prepare("SELECT node_id AS nodeId, state FROM flow_step WHERE org_id = ? AND run_id = ?")
        .all(job.orgId, job.runId)
        .map((row) => [row.nodeId as string, row.state as string]),
    );
    const outputs = this.#outputs(job);
    return parents.some((parent) => {
      if (states.get(parent) !== "done") return false;
      if (spec.nodes.find((item) => item.id === parent)?.kind !== "branch") return true;
      return (outputs.get(parent) as { edge: string | null } | undefined)?.edge === node.id;
    });
  }

  /** A delay or an approval. The run leaves the in-flight count while it waits, so its slot goes to another run. */
  #wait(job: Job, step: StepRow, node: FlowNode) {
    transition("ready", "waiting");
    this.#save(job, step, "waiting", null, null);
    const wakeAt = node.kind === "delay" ? this.#now() + node.minutes * MINUTE_MS : null;
    this.#db.prepare("UPDATE flow_step SET wake_at = ? WHERE org_id = ? AND id = ?").run(wakeAt, job.orgId, step.id);
    this.#resume(job.orgId, job.workspaceId);
  }

  #settle(job: Job, stepId: string, attempt: FlowAttempt) {
    transaction(this.#db, () => {
      const step = this.#step(job.orgId, stepId);
      if (step?.state !== "started") return;
      if (attempt.status === "busy") {
        const delay = busyDelay(step.busyWaits);
        if (delay === undefined) {
          transition("started", "failed");
          this.#save(job, step, "failed", "La app siguió ocupada.", null);
          this.#failRunState(job);
          return;
        }
        transition("started", "ready");
        this.#db
          .prepare("UPDATE flow_step SET state = 'ready', busy_waits = ?, not_before = ? WHERE org_id = ? AND id = ?")
          .run(step.busyWaits + 1, this.#now() + delay, job.orgId, step.id);
        return;
      }
      const marked = step.effectMarker === 1;
      const to =
        attempt.status === "silent"
          ? afterSilence(marked)
          : afterAnswer(attempt.unknownWrite, attempt.status === "done");
      let error: string | null = null;
      let output: string | null = null;
      let state = to;
      if (attempt.status === "done") {
        const text = JSON.stringify(attempt.value);
        if (exceedsOutputLimit(text)) {
          if (state === "done") state = "failed";
          error = "El resultado del paso supera 1 MiB.";
        } else {
          output = text;
        }
      } else if (state === "failed") {
        error = attempt.status === "failed" ? attempt.message : "La app no respondió.";
      } else if (state === "unknown" && attempt.status === "silent") {
        error = "La app no respondió.";
      }
      transition("started", state);
      this.#save(job, step, state, error, output);
      if (state === "failed") this.#failRunState(job);
      else if (state === "unknown") this.#block(job);
      else this.#advance(job);
    });
  }

  #save(job: Job, step: StepRow, state: StepState, error: string | null, output: string | null) {
    this.#db
      .prepare("UPDATE flow_step SET state = ?, error = ?, output = ? WHERE org_id = ? AND id = ?")
      .run(state, error, output, job.orgId, step.id);
    this.#record(job, step, state);
  }

  #record(job: Job, step: Pick<StepRow, "id" | "nodeId" | "invocationId">, state: StepState) {
    this.#audit.append(
      job.orgId as OrgId,
      "flow.step",
      step.id,
      { runId: job.runId, nodeId: step.nodeId, state, invocationId: step.invocationId },
      `flow:${job.flowId}`,
    );
  }

  #advance(job: Job) {
    const remaining = this.#db
      .prepare(
        `SELECT count(*) AS count FROM flow_step WHERE org_id = ? AND run_id = ? AND state IN ('ready', 'started', 'waiting')`,
      )
      .get(job.orgId, job.runId)?.count;
    const now = this.#now();
    if (Number(remaining) === 0) {
      this.#db
        .prepare("UPDATE flow_run SET state = 'done', updated_at = ? WHERE org_id = ? AND id = ?")
        .run(now, job.orgId, job.runId);
      this.#resume(job.orgId, job.workspaceId);
      return;
    }
    if (this.#enabledNow(job.orgId, job.flowId) === null) {
      this.#db
        .prepare("UPDATE flow_run SET state = 'paused', updated_at = ? WHERE org_id = ? AND id = ?")
        .run(now, job.orgId, job.runId);
      this.#forgetFailure(job.runId);
      this.#resume(job.orgId, job.workspaceId);
    }
  }

  #failRun(job: Job, step: StepRow, error: string) {
    transition(step.state as StepState, "failed");
    this.#save(job, step, "failed", error, null);
    this.#failRunState(job);
  }

  #failStep(run: OwnedRun, step: StepRow, error: string) {
    const job = this.#jobFrom(run);
    this.#save(job, step, "failed", error, null);
    this.#failRunState(job);
  }

  #failRunState(job: Job) {
    this.#db
      .prepare("UPDATE flow_run SET state = 'failed', updated_at = ? WHERE org_id = ? AND id = ?")
      .run(this.#now(), job.orgId, job.runId);
    this.#resume(job.orgId, job.workspaceId);
  }

  #block(job: Job) {
    this.#db
      .prepare("UPDATE flow_run SET state = 'blocked', updated_at = ? WHERE org_id = ? AND id = ?")
      .run(this.#now(), job.orgId, job.runId);
    this.#resume(job.orgId, job.workspaceId);
  }

  #pause(job: Job) {
    this.#db
      .prepare("UPDATE flow_run SET state = 'paused', updated_at = ? WHERE org_id = ? AND id = ? AND state = 'active'")
      .run(this.#now(), job.orgId, job.runId);
    this.#resume(job.orgId, job.workspaceId);
    this.#releaseStart(job.runId);
  }

  /** The pause write is what frees the workspace. Keep retrying it on the save backoff until it lands or shutdown. */
  #schedulePause(job: Job, error: unknown) {
    this.#unstartable.add(job.runId);
    void this.#retryPause(job, error);
  }

  async #retryPause(job: Job, error: unknown) {
    for (let index = 0; ; index++) {
      const delay = SAVE_BACKOFF_MS[index] ?? FAILURE_RETRY_MS;
      try {
        if (await this.#delay(delay, job.runId)) return;
      } catch {
        return;
      }
      if (this.#closed) return;
      try {
        this.#pause(job);
        this.#launch();
        return;
      } catch (next) {
        error = next;
        this.#unstartable.add(job.runId);
      }
    }
  }

  #resume(orgId: string, workspaceId: string): string[] {
    const activated: string[] = [];
    let room = MAX_IN_FLIGHT - this.#count(orgId, workspaceId, "active");
    const paused = this.#db
      .prepare(
        `SELECT r.id, ${PARKED} AS parked FROM flow_run r JOIN flow f ON f.org_id = r.org_id AND f.id = r.flow_id
         WHERE r.org_id = ? AND r.workspace_id = ? AND r.state = 'paused' AND f.enabled = 1
         ORDER BY r.created_at, r.id`,
      )
      .all(orgId, workspaceId) as { id: string; parked: number }[];
    for (const row of paused) {
      // A run that waits at a delay or an approval holds no slot, so it needs none to go back to waiting.
      if (!row.parked && room <= 0) continue;
      const result = this.#db
        .prepare(
          "UPDATE flow_run SET state = 'active', updated_at = ? WHERE org_id = ? AND id = ? AND state = 'paused'",
        )
        .run(this.#now(), orgId, row.id);
      if (Number(result.changes) > 0) activated.push(row.id);
      if (!row.parked) room -= 1;
    }
    return activated;
  }

  #note(orgId: string, stepId: string, invocationId: string) {
    if (this.#closed) return;
    transaction(this.#db, () => {
      this.#db
        .prepare(
          `UPDATE flow_step SET invocation_id = ?, attempts = json_insert(attempts, '$[#]', ?)
           WHERE org_id = ? AND id = ?`,
        )
        .run(invocationId, invocationId, orgId, stepId);
    });
  }

  #durable<T>(write: () => T): T {
    this.#db.exec("PRAGMA synchronous = FULL");
    try {
      return transaction(this.#db, write);
    } finally {
      this.#db.exec("PRAGMA synchronous = NORMAL");
    }
  }

  #outputs(job: Job) {
    const rows = this.#db
      .prepare(
        `SELECT node_id AS nodeId, output FROM flow_step
         WHERE org_id = ? AND run_id = ? AND state = 'done' AND output IS NOT NULL`,
      )
      .all(job.orgId, job.runId);
    const outputs = new Map<string, JsonValue>();
    for (const row of rows) outputs.set(row.nodeId as string, JSON.parse(row.output as string) as JsonValue);
    return outputs;
  }

  /** The first unfinished step of each active run, when that step is ready. */
  #candidates(): Job[] {
    return this.#db
      .prepare(
        `SELECT r.org_id AS orgId, r.id AS runId, r.flow_id AS flowId, r.version, r.workspace_id AS workspaceId,
                r.input, s.id AS stepId, s.not_before AS notBefore, f.enabled
         FROM flow_run r
         JOIN flow f ON f.org_id = r.org_id AND f.id = r.flow_id
         JOIN flow_step s ON s.org_id = r.org_id AND s.run_id = r.id
         WHERE r.state = 'active' AND s.state = 'ready'
           AND NOT EXISTS (
             SELECT 1 FROM flow_step earlier
             WHERE earlier.org_id = s.org_id AND earlier.run_id = s.run_id
               AND earlier.position < s.position
               AND earlier.state NOT IN ('done', 'skipped'))
         ORDER BY s.not_before, r.created_at, s.position`,
      )
      .all() as Job[];
  }

  #count(orgId: string, workspaceId: string, which: "active" | "unfinished") {
    // In flight is an active run with no waiting step. Unfinished is every run that is not done or failed:
    // in flight, paused, blocked, or waiting. Admission holds that count under the waiting bound.
    let match: string;
    switch (which) {
      case "active":
        match = `r.state = 'active' AND NOT ${PARKED}`;
        break;
      case "unfinished":
        match = `r.state NOT IN ('done', 'failed')`;
        break;
      default: {
        const unreachable: never = which;
        throw unreachable;
      }
    }
    const row = this.#db
      .prepare(`SELECT count(*) AS count FROM flow_run r WHERE r.org_id = ? AND r.workspace_id = ? AND ${match}`)
      .get(orgId, workspaceId);
    return Number(row?.count ?? 0);
  }

  #workspace(scope: Scope, workspaceId: unknown) {
    const { org, actor } = scopeOf(scope);
    if (typeof workspaceId !== "string") throw unavailable();
    const row = this.#db
      .prepare("SELECT id FROM workspace WHERE org_id = ? AND id = ? AND owner_id IS ?")
      .get(org, workspaceId, actor);
    if (!row) throw unavailable();
    return { org, actor, workspaceId };
  }

  #ownedFlow(scope: Scope, flowId: unknown): OwnedFlow {
    const { org, actor } = scopeOf(scope);
    if (typeof flowId !== "string") throw unavailable();
    const row = this.#db
      .prepare(
        `SELECT f.id, f.workspace_id AS workspaceId, f.enabled, f.enabled_version AS enabledVersion
         FROM flow f JOIN workspace w ON w.org_id = f.org_id AND w.id = f.workspace_id
         WHERE f.org_id = ? AND f.id = ? AND w.owner_id IS ?`,
      )
      .get(org, flowId, actor) as Omit<OwnedFlow, "orgId" | "actor"> | undefined;
    if (!row) throw unavailable();
    return { ...row, orgId: org, actor };
  }

  #ownedRun(scope: Scope, runId: unknown): OwnedRun {
    const { org, actor } = scopeOf(scope);
    if (typeof runId !== "string") throw unavailable();
    const row = this.#db
      .prepare(
        `SELECT r.id, r.flow_id AS flowId, r.version, r.workspace_id AS workspaceId, r.state, r.input
         FROM flow_run r JOIN workspace w ON w.org_id = r.org_id AND w.id = r.workspace_id
         WHERE r.org_id = ? AND r.id = ? AND w.owner_id IS ?`,
      )
      .get(org, runId, actor) as Omit<OwnedRun, "orgId" | "actor"> | undefined;
    if (!row) throw unavailable();
    return { ...row, orgId: org, actor };
  }

  #info(orgId: string, flowId: string): FlowInfo {
    const row = this.#db
      .prepare(
        `SELECT id, name, workspace_id AS workspaceId, enabled, enabled_version AS enabledVersion,
                (SELECT max(version) FROM flow_version v WHERE v.org_id = flow.org_id AND v.flow_id = flow.id) AS latest
         FROM flow WHERE org_id = ? AND id = ?`,
      )
      .get(orgId, flowId) as {
      id: string;
      name: string;
      workspaceId: string;
      enabled: number;
      enabledVersion: number | null;
      latest: number;
    };
    return {
      id: row.id,
      name: row.name,
      workspaceId: row.workspaceId as FlowInfo["workspaceId"],
      enabled: row.enabled === 1,
      version: row.enabledVersion ?? row.latest,
    };
  }

  #view(run: OwnedRun): FlowRunView {
    const steps = this.#db
      .prepare(
        `SELECT id, node_id AS nodeId, state, invocation_id AS invocationId, attempts, output, error,
                wake_at AS wakeAt, decision
         FROM flow_step WHERE org_id = ? AND run_id = ? ORDER BY position`,
      )
      .all(run.orgId, run.id) as StepViewRow[];
    return {
      id: run.id,
      flowId: run.flowId,
      version: run.version,
      state: run.state === "active" && steps.some((step) => step.state === "waiting") ? "waiting" : run.state,
      input: JSON.parse(run.input) as JsonValue,
      steps: steps.map((step) => this.#stepView(step)),
    };
  }

  #stepView(step: StepViewRow): FlowStepView {
    return {
      id: step.id,
      nodeId: step.nodeId,
      state: step.state,
      invocationId: step.invocationId,
      attempts: JSON.parse(step.attempts) as string[],
      output: step.output === null ? null : (JSON.parse(step.output) as JsonValue),
      error: step.error,
      until: step.state === "waiting" && step.wakeAt !== null ? new Date(step.wakeAt).toISOString() : null,
      decision: step.decision,
    };
  }

  #insertVersion(orgId: string, flowId: string, version: number, spec: FlowSpec, now: number) {
    this.#db
      .prepare("INSERT INTO flow_version (org_id, flow_id, version, spec, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(orgId, flowId, version, JSON.stringify(spec), now);
  }

  #nextVersion(orgId: string, flowId: string) {
    const row = this.#db
      .prepare("SELECT max(version) AS version FROM flow_version WHERE org_id = ? AND flow_id = ?")
      .get(orgId, flowId);
    return Number(row?.version ?? 0) + 1;
  }

  #version(flow: OwnedFlow, version: unknown) {
    const selected =
      version === undefined
        ? flow.enabledVersion
        : typeof version === "number" && Number.isInteger(version)
          ? version
          : undefined;
    if (typeof selected !== "number") throw new StoreInputError("Esa versión no existe.");
    const row = this.#db
      .prepare("SELECT version, spec FROM flow_version WHERE org_id = ? AND flow_id = ? AND version = ?")
      .get(flow.orgId, flow.id, selected) as { version: number; spec: string } | undefined;
    if (!row) throw new StoreInputError("Esa versión no existe.");
    return row;
  }

  #appIds(orgId: string, workspaceId: string) {
    return new Set(
      this.#db
        .prepare("SELECT id FROM app WHERE org_id = ? AND workspace_id = ?")
        .all(orgId, workspaceId)
        .map((row) => row.id as string),
    );
  }

  #parseSpec(orgId: OrgId, workspaceId: string, spec: unknown): FlowSpec {
    const resources = this.#db
      .prepare("SELECT id FROM resource WHERE org_id = ? AND workspace_id = ? AND type = 'kv'")
      .all(orgId, workspaceId)
      .map((row) => row.id as string);
    return parseFlowSpec(spec, this.#appIds(orgId, workspaceId), new Set(resources));
  }

  #enabledNow(orgId: string, flowId: string) {
    const row = this.#db
      .prepare("SELECT enabled, enabled_version AS version FROM flow WHERE org_id = ? AND id = ?")
      .get(orgId, flowId) as { enabled: number; version: number | null } | undefined;
    return row?.enabled === 1 ? row.version : null;
  }

  #spec(orgId: string, flowId: string, version: number): FlowSpec {
    const row = this.#db
      .prepare("SELECT spec FROM flow_version WHERE org_id = ? AND flow_id = ? AND version = ?")
      .get(orgId, flowId, version);
    return parseFlowSpec(JSON.parse(row?.spec as string) as unknown);
  }

  #step(orgId: string, stepId: string): StepRow | undefined {
    const row = this.#db
      .prepare(
        `SELECT id, run_id AS runId, node_id AS nodeId, position, state, invocation_id AS invocationId, attempts,
                effect_marker AS effectMarker, restart_retried AS restartRetried, busy_waits AS busyWaits,
                not_before AS notBefore, output, error
         FROM flow_step WHERE org_id = ? AND id = ?`,
      )
      .get(orgId, stepId) as StepRow | undefined;
    return row;
  }

  #state(orgId: string, stepId: string) {
    return this.#db.prepare("SELECT state FROM flow_step WHERE org_id = ? AND id = ?").get(orgId, stepId)?.state as
      | string
      | undefined;
  }

  #runState(orgId: string, runId: string) {
    return this.#db.prepare("SELECT state FROM flow_run WHERE org_id = ? AND id = ?").get(orgId, runId)?.state as
      | string
      | undefined;
  }

  #stepWhere(orgId: string, runId: string, state: StepState) {
    return this.#db
      .prepare(
        `SELECT id, run_id AS runId, node_id AS nodeId, position, state, invocation_id AS invocationId, attempts,
                effect_marker AS effectMarker, restart_retried AS restartRetried, busy_waits AS busyWaits,
                not_before AS notBefore, output, error
         FROM flow_step WHERE org_id = ? AND run_id = ? AND state = ? ORDER BY position LIMIT 1`,
      )
      .get(orgId, runId, state) as StepRow | undefined;
  }

  #nextReady(orgId: string, runId: string) {
    return this.#stepWhere(orgId, runId, "ready");
  }

  #scope(orgId: string, workspaceId: string): Scope {
    const owner = this.#db
      .prepare("SELECT owner_id AS ownerId FROM workspace WHERE org_id = ? AND id = ?")
      .get(orgId, workspaceId) as { ownerId: string | null } | undefined;
    if (!owner || owner.ownerId === null) return orgId as OrgId;
    const user = this.#db
      .prepare("SELECT id, org_id AS orgId, email, role FROM user WHERE org_id = ? AND id = ?")
      .get(orgId, owner.ownerId);
    return (user as Identity | undefined) ?? (orgId as OrgId);
  }

  #jobFrom(run: OwnedRun): Job {
    return {
      orgId: run.orgId,
      runId: run.id,
      flowId: run.flowId,
      version: run.version,
      workspaceId: run.workspaceId,
      input: run.input,
      stepId: "",
      notBefore: 0,
      enabled: 1,
    };
  }
}

type Job = {
  orgId: string;
  runId: string;
  flowId: string;
  version: number;
  workspaceId: string;
  input: string;
  stepId: string;
  notBefore: number;
  enabled: number;
};

type OwnedFlow = {
  orgId: OrgId;
  actor: string | null;
  id: string;
  workspaceId: string;
  enabled: number;
  enabledVersion: number | null;
};

type FlowWorkspace = Pick<OwnedFlow, "orgId" | "workspaceId">;

/** A FlowSpec that the agent proposed in a chat, which the owner confirms or cancels. */
export type FlowProposal = {
  id: string;
  chatId: string;
  workspaceId: string;
  state: "proposed" | "cancelled" | "confirmed";
  flowId: string | null;
  spec: FlowSpec;
  /** The chat read an Approved MCP source, so confirming copies its requirements onto the flow. */
  sourced: boolean;
};

export type FlowProposalSummary = Pick<FlowProposal, "id" | "state" | "flowId"> & {
  steps: number;
  trigger: FlowNode["kind"];
};
type RunFlow = Pick<OwnedFlow, "id"> & FlowWorkspace & { version: number };
type RunSource = { kind: "manual"; actor: string | null } | TriggerSource;

type OwnedRun = {
  orgId: OrgId;
  actor: string | null;
  id: string;
  flowId: string;
  version: number;
  workspaceId: string;
  state: string;
  input: string;
};
