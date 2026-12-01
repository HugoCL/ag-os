/**
 * The editor's decisions that do not need a browser: what a field shows, when a flow is unsaved, what a save keeps,
 * when a run's view asks again, which version Ejecutar runs, and what a manual run sends. The components call these,
 * so a test of this module fails when the editor's path breaks.
 */
import type { FlowInfo } from "../../protocol/src/store-api.ts";
import {
  type Canvas,
  type ConstantType,
  constantDraft,
  constantValue,
  type FieldDraft,
  type FlowApp,
  type FlowNode,
  type FlowSpec,
  invalidDrafts,
  isTriggerKind,
  type Json,
  MAX_DELAY,
  MIN_DELAY,
  runIsOpen,
} from "./flow-model.ts";

type ConstantText = { type: ConstantType; text: string };

/**
 * What a constant field shows: its invalid draft, else the text last typed while it still means the value, else the
 * value's own form. A list can shift under the field, as when an earlier argument is removed.
 */
export function constantField(
  draft: FieldDraft | undefined,
  typed: ConstantText | undefined,
  value: unknown,
): ConstantText {
  if (draft) return { type: draft.type ?? "json", text: draft.text };
  if (typed && JSON.stringify(constantValue(typed.type, typed.text)) === JSON.stringify(value)) return typed;
  return constantDraft(value);
}

/** The value a constant field holds, or the draft that keeps the text until it is one. */
export function constantInput(next: ConstantText): { value: Json } | { draft: FieldDraft } {
  const value = constantValue(next.type, next.text);
  if (value !== undefined) return { value };
  return { draft: { ...next, error: next.type === "number" ? "Escribe un número." : "Escribe JSON válido." } };
}

export const DELAY_ERROR = "Escribe un número entero de 1 a 43 200.";

export function delayDraft(text: string): { minutes: number } | { error: string } {
  const minutes = Number(text);
  if (!text.trim() || !Number.isInteger(minutes) || minutes < MIN_DELAY || minutes > MAX_DELAY) {
    return { error: DELAY_ERROR };
  }
  return { minutes };
}

/** What the delay field shows, by the same rule as a constant field. */
export function delayField(draft: FieldDraft | undefined, typed: string | undefined, minutes: number): string {
  if (draft) return draft.text;
  if (typed !== undefined && Number(typed) === minutes && typed.trim()) return typed;
  return String(minutes);
}

/** A flow has unsaved changes when its spec differs from the saved one or a field holds an invalid draft. */
export const unsaved = (canvas: Canvas, saved: string) =>
  JSON.stringify(canvas.spec) !== saved || invalidDrafts(canvas).size > 0;

/** The name a proposal starts with. Changing it is an edit the guard protects. */
export const PROPOSED_NAME = "Flujo propuesto";

/** A proposal has edits to lose when its name or its spec changed, or a field holds an invalid draft. */
export const proposalEdited = (canvas: Canvas, proposed: string, name: string) =>
  name !== PROPOSED_NAME || unsaved(canvas, proposed);

/**
 * What Confirmar sends, or why it cannot yet: an empty name, or a field that holds an invalid draft. A draft blocks
 * Confirmar as it blocks Guardar, because the spec still has the last valid value and the draft would be lost.
 */
export function proposalToConfirm(
  name: string,
  canvas: Canvas,
): { name: string; spec: FlowSpec } | { blocked: "name" | "drafts" } {
  if (!name.trim()) return { blocked: "name" };
  if (invalidDrafts(canvas).size) return { blocked: "drafts" };
  return { name: name.trim(), spec: canvas.spec };
}

/** Confirmar and Descartar end the proposal, so they clear the unsaved mark before the Shell's guard reads it. */
export function leaveDone(markUnsaved: (unsaved: boolean) => void, leave: () => void) {
  markUnsaved(false);
  leave();
}

/**
 * The canvas after a save answers. Edits made while the save was pending stay, and the flow stays unsaved, because
 * the saved spec is the one that was sent.
 */
export function afterSave(sent: string, current: Canvas, saved: FlowSpec): Canvas {
  return JSON.stringify(current.spec) === sent ? { ...current, spec: saved } : current;
}

export const POLL_MS = 4_000;
const FIRST_RETRY_MS = 1_000;
const LAST_RETRY_MS = 30_000;

/**
 * When an open run's view asks again: every 4 s while the run can change, after 1 s doubling to 30 s when a request
 * fails, and never once the run is closed or the kernel refuses it.
 */
export function nextPoll(
  outcome: { ok: true; state: string } | { ok: false; status: number },
  failures: number,
): { delay: number; failures: number } | undefined {
  if (outcome.ok) return runIsOpen(outcome.state) ? { delay: POLL_MS, failures: 0 } : undefined;
  if (outcome.status === 401 || outcome.status === 403 || outcome.status === 404) return undefined;
  return { delay: Math.min(FIRST_RETRY_MS * 2 ** failures, LAST_RETRY_MS), failures: failures + 1 };
}

type Detail = { flow: FlowInfo; version: number; latest: number; spec: FlowSpec };

/**
 * The version Ejecutar runs and whether its trigger is manual. An active flow runs its enabled version, whose spec is
 * the saved latest one or `enabled`, loaded apart when it is older. An inactive flow would run its latest saved
 * version once activated. The canvas, saved or not, never decides.
 */
export function runTarget(
  detail: Detail,
  enabled: FlowSpec | undefined,
): { version: number; manual: boolean; enabled: boolean } | undefined {
  const active = detail.flow.enabled;
  const version = active ? detail.flow.version : detail.latest;
  const spec = version === detail.latest ? detail.spec : enabled;
  if (!spec) return undefined;
  return { version, manual: spec.nodes.some((node) => node.kind === "trigger.manual"), enabled: active };
}

/** A manual run's input: empty is `null`, anything else must be JSON. */
export function parseRunInput(text: string): { ok: true; value: Json } | { ok: false; error: string } {
  if (!text.trim()) return { ok: true, value: null };
  try {
    return { ok: true, value: JSON.parse(text) as Json };
  } catch {
    return { ok: false, error: "Escribe JSON válido o deja la entrada vacía." };
  }
}

/**
 * Runs `action` unless the previous one is still pending. A button's loading state is too late for a second click in
 * the same frame, so the flag is a ref.
 */
export async function exclusive(pending: { current: boolean }, action: () => Promise<void>): Promise<void> {
  if (pending.current) return;
  pending.current = true;
  try {
    await action();
  } finally {
    pending.current = false;
  }
}

type ChangeTrigger = Extract<FlowNode, { kind: "trigger.change" }>;

/** A change trigger that watches the other kind of data, with the defaults the panel starts from. */
export function switchWatch(node: ChangeTrigger, kind: string, apps: readonly FlowApp[]): ChangeTrigger {
  return {
    ...node,
    watch:
      kind === "kv"
        ? { kind: "kv", resourceId: "", keys: ["items"] }
        : { kind: "sqlite", appId: apps[0]?.id ?? "", tables: ["items"] },
  };
}

/**
 * The list field of a change trigger. Its key changes with the kind it watches, so switching the kind gives the
 * field a new input with the new text instead of the old one.
 */
export function watchListField(watch: ChangeTrigger["watch"]) {
  return watch.kind === "kv"
    ? { key: "kv", label: "Claves", text: watch.keys.join(", ") }
    : { key: "sqlite", label: "Tablas", text: watch.tables.join(", ") };
}

export const triggerOf = (spec: FlowSpec) => spec.nodes.find((node) => isTriggerKind(node.kind));
