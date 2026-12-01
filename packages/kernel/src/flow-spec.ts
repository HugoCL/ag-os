import type { JsonValue } from "@ag-os/protocol";
import { parseJsonValue, StoreInputError } from "@ag-os/protocol";
import { CHANGE_SET_LIMIT, canonicalTable } from "./change-sets.ts";
import { kv } from "./resources.ts";

/** Version 1 of a FlowSpec. ADR 0020. The kernel refuses every other version and every other node kind. */
export const FLOW_SPEC_VERSION = 1;
export const MAX_FLOW_NODES = 50;
const MAX_ARGUMENTS = 32;
const MAX_ID = 64;

/** A value found by JSON pointer in the run input or in the output of a graph predecessor. */
export type FlowReference = { source: "input"; pointer: string } | { source: "node"; node: string; pointer: string };
export type FlowArgument = { constant: JsonValue } | FlowReference;

export type ChangeWatch =
  | { kind: "kv"; resourceId: string; keys: string[] }
  | { kind: "sqlite"; appId: string; tables: string[] };
export type TriggerNode =
  | { id: string; kind: "trigger.manual" }
  | { id: string; kind: "trigger.schedule"; cron: string }
  | { id: string; kind: "trigger.change"; watch: ChangeWatch };
export type InvokeNode = {
  id: string;
  kind: "app.invoke";
  appId: string;
  method: string;
  arguments: FlowArgument[];
};
export const COMPARISONS = ["equals", "not_equals", "less_than", "greater_than", "exists"] as const;
export type Comparison = (typeof COMPARISONS)[number];
/** One comparison of a branch. `exists` has no constant, and every other comparison has one. */
export type BranchCase = { read: FlowReference; compare: Comparison; value?: JsonValue; to: string };
export type BranchNode = { id: string; kind: "branch"; cases: BranchCase[]; default?: string };
export const MAX_BRANCH_CASES = 16;
/** A delay lasts from one minute to 30 days. */
export const MIN_DELAY_MINUTES = 1;
export const MAX_DELAY_MINUTES = 30 * 24 * 60;
export type DelayNode = { id: string; kind: "delay"; minutes: number };
export type ApprovalNode = { id: string; kind: "approval" };
export type FlowNode = TriggerNode | InvokeNode | BranchNode | DelayNode | ApprovalNode;

/** The roots of a flow. Only a trigger starts a run, and only a trigger is completed with the run input. */
export const isTrigger = (node: FlowNode): node is TriggerNode => node.kind.startsWith("trigger.");

/** The node the scheduler may call an App for. The kernel evaluates or waits on every other kind itself, so one here is a bug. */
export function invokable(node: FlowNode): InvokeNode {
  if (node.kind !== "app.invoke") throw new Error(`El nodo ${node.id} no se puede invocar.`);
  return node;
}

export type FlowSpec = {
  version: typeof FLOW_SPEC_VERSION;
  nodes: FlowNode[];
  edges: { from: string; to: string }[];
};

const refuse = (message: string): never => {
  throw new StoreInputError(message);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const keysAre = (value: Record<string, unknown>, expected: readonly string[]) => {
  const keys = Object.keys(value);
  return keys.length === expected.length && expected.every((key) => keys.includes(key));
};

const identifier = (value: unknown, message: string): string => {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > MAX_ID ||
    !value.isWellFormed() ||
    /\p{Cc}/u.test(value)
  ) {
    return refuse(message);
  }
  return value;
};

export const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const badCron = "El horario debe ser una expresión cron UTC de cinco campos.";

function cronField(field: string, min: number, max: number): number[] {
  const values = new Set<number>();
  for (const item of field.split(",")) {
    const match = /^(\*|[0-9]{1,2})(?:-([0-9]{1,2}))?(?:\/([0-9]{1,2}))?$/.exec(item);
    if (!match || (match[1] === "*" && match[2])) return refuse(badCron);
    const start = match[1] === "*" ? min : Number(match[1]);
    const end = match[1] === "*" ? max : Number(match[2] ?? match[1]);
    const step = match[3] ? Number(match[3]) : 1;
    if (start < min || end > max || start > end || step === 0 || (match[3] && match[1] !== "*" && !match[2])) {
      return refuse(badCron);
    }
    for (let value = start; value <= end; value += step) values.add(value);
  }
  return [...values].sort((left, right) => left - right);
}

function parseCron(raw: unknown) {
  if (typeof raw !== "string" || raw.length > 256 || /[^0-9*,/\- \t]/.test(raw)) return refuse(badCron);
  const [minute, hour, day, month, weekday, extra] = raw.trim().split(/[ \t]+/);
  if (!minute || !hour || !day || !month || !weekday || extra !== undefined) return refuse(badCron);
  return {
    text: raw,
    minutes: cronField(minute, 0, 59),
    hours: cronField(hour, 0, 23),
    days: cronField(day, 1, 31),
    months: cronField(month, 1, 12),
    weekdays: cronField(weekday, 0, 7).map((value) => value % 7),
    eitherDay: !day.startsWith("*") && !weekday.startsWith("*"),
  };
}

/** Count scheduled UTC minutes in (after, through] and find the latest without walking every missed minute. */
export function dueSchedule(cron: string, after: number, through: number) {
  const schedule = parseCron(cron);
  const offsets = schedule.hours.flatMap((hour) => schedule.minutes.map((minute) => (hour * 60 + minute) * MINUTE_MS));
  let count = 0;
  let latest: number | undefined;
  for (let at = Math.floor((after + MINUTE_MS) / DAY_MS) * DAY_MS; at <= through; at += DAY_MS) {
    const date = new Date(at);
    if (!schedule.months.includes(date.getUTCMonth() + 1)) continue;
    const day = schedule.days.includes(date.getUTCDate());
    const weekday = schedule.weekdays.includes(date.getUTCDay());
    if (!(schedule.eitherDay ? day || weekday : day && weekday)) continue;
    const due =
      at > after && at + DAY_MS <= through
        ? offsets
        : offsets.filter((offset) => at + offset > after && at + offset <= through);
    const last = due.at(-1);
    if (last === undefined) continue;
    count += due.length;
    latest = at + last;
  }
  return { count, latest };
}

const badWatch = "El disparador de cambios no es válido.";

function watchedNames(value: unknown, kind: ChangeWatch["kind"]): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > CHANGE_SET_LIMIT) return refuse(badWatch);
  const names = new Set<string>();
  for (const name of value) {
    if (typeof name !== "string" || !name.isWellFormed()) return refuse(badWatch);
    if (kind === "kv") {
      if (!kv.methods.get.args([name])) return refuse(badWatch);
      names.add(name);
    } else {
      if (name.includes("\0")) return refuse(badWatch);
      names.add(canonicalTable(name));
    }
  }
  return [...names];
}

function parseWatch(value: unknown, apps?: ReadonlySet<string>, resources?: ReadonlySet<string>): ChangeWatch {
  if (!isRecord(value)) return refuse(badWatch);
  if (value.kind === "kv" && keysAre(value, ["kind", "resourceId", "keys"])) {
    const resourceId = identifier(value.resourceId, badWatch);
    if (resources && !resources.has(resourceId)) return refuse("El recurso kv no pertenece a este workspace.");
    return { kind: "kv", resourceId, keys: watchedNames(value.keys, "kv") };
  }
  if (value.kind === "sqlite" && keysAre(value, ["kind", "appId", "tables"])) {
    const appId = identifier(value.appId, badWatch);
    if (apps && !apps.has(appId)) return refuse("La app no pertenece a este workspace.");
    return { kind: "sqlite", appId, tables: watchedNames(value.tables, "sqlite") };
  }
  return refuse(badWatch);
}

/** A JSON pointer is empty or starts with `/`, and `~` escapes only as `~0` and `~1`. The empty pointer is the whole document. */
const pointer = (value: unknown) => {
  if (value === "") return "";
  const text = identifier(value, "Un argumento tiene un puntero JSON no válido.");
  if (!text.startsWith("/")) return refuse("Un argumento tiene un puntero JSON no válido.");
  for (const token of text.slice(1).split("/")) {
    if (/~(?!0|1)/.test(token)) return refuse("Un argumento tiene un puntero JSON no válido.");
  }
  return text;
};

/** The run input or a graph predecessor, and a pointer into it. An argument and a branch share this check. */
const reference = (value: Record<string, unknown>, predecessors: ReadonlySet<string>): FlowReference | undefined => {
  if (keysAre(value, ["source", "pointer"]) && value.source === "input") {
    return { source: "input", pointer: pointer(value.pointer) };
  }
  if (keysAre(value, ["source", "node", "pointer"]) && value.source === "node") {
    const node = identifier(value.node, "Un argumento apunta a un nodo que no existe.");
    if (!predecessors.has(node)) return refuse("Un argumento apunta a un nodo que no es predecesor.");
    return { source: "node", node, pointer: pointer(value.pointer) };
  }
  return undefined;
};

const argument = (value: unknown, predecessors: ReadonlySet<string>): FlowArgument => {
  if (!isRecord(value)) return refuse("Un argumento del flujo no es válido.");
  if (keysAre(value, ["constant"])) {
    const parsed = parseJsonValue(value.constant);
    if (!parsed.ok) return refuse("Un argumento constante no es JSON.");
    return { constant: parsed.value };
  }
  return reference(value, predecessors) ?? refuse("Un argumento del flujo no es válido.");
};

const badBranch = "Una bifurcación no es válida.";
const badDelay = "La espera debe durar de 1 minuto a 30 días.";

/** The cases of a branch. Each `to` is an edge that leaves the branch, so a case cannot jump over the graph. */
function branchCases(value: unknown, predecessors: ReadonlySet<string>, successors: readonly string[]): BranchCase[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_BRANCH_CASES) return refuse(badBranch);
  return value.map((item: unknown) => {
    if (!isRecord(item) || !isRecord(item.read)) return refuse(badBranch);
    const compare = COMPARISONS.find((name) => name === item.compare);
    if (!compare) return refuse(badBranch);
    const read = reference(item.read, predecessors);
    const to = identifier(item.to, badBranch);
    if (!read || !successors.includes(to)) return refuse(badBranch);
    if (compare === "exists") {
      if (!keysAre(item, ["read", "compare", "to"])) return refuse(badBranch);
      return { read, compare, to };
    }
    if (!keysAre(item, ["read", "compare", "value", "to"])) return refuse(badBranch);
    const parsed = parseJsonValue(item.value);
    if (!parsed.ok) return refuse(badBranch);
    if ((compare === "less_than" || compare === "greater_than") && typeof parsed.value !== "number") {
      return refuse(badBranch);
    }
    return { read, compare, value: parsed.value, to };
  });
}

const ancestorsOf = (incoming: ReadonlyMap<string, readonly string[]>) => {
  const memo = new Map<string, Set<string>>();
  const walk = (id: string): Set<string> => {
    const known = memo.get(id);
    if (known) return known;
    const found = new Set<string>();
    memo.set(id, found);
    for (const parent of incoming.get(id) ?? []) {
      found.add(parent);
      for (const older of walk(parent)) found.add(older);
    }
    return found;
  };
  for (const id of incoming.keys()) walk(id);
  return memo;
};

const hasCycle = (nodes: readonly string[], outgoing: ReadonlyMap<string, readonly string[]>) => {
  const color = new Map<string, "open" | "done">();
  const visit = (id: string): boolean => {
    const state = color.get(id);
    if (state === "open") return true;
    if (state === "done") return false;
    color.set(id, "open");
    for (const next of outgoing.get(id) ?? []) {
      if (visit(next)) return true;
    }
    color.set(id, "done");
    return false;
  };
  return nodes.some((id) => visit(id));
};

/**
 * Parses a FlowSpec of version 1. `apps` is the set of App ids in the flow's workspace. A missing set skips that
 * check, which only the unit tests of the graph use. The service always passes the workspace.
 */
export function parseFlowSpec(raw: unknown, apps?: ReadonlySet<string>, resources?: ReadonlySet<string>): FlowSpec {
  if (!isRecord(raw) || !keysAre(raw, ["version", "nodes", "edges"]))
    return refuse("El flujo debe ser un objeto con versión, nodos y aristas.");
  if (raw.version !== FLOW_SPEC_VERSION) return refuse("La versión del flujo no es 1.");
  if (!Array.isArray(raw.nodes) || !Array.isArray(raw.edges))
    return refuse("El flujo debe ser un objeto con versión, nodos y aristas.");
  if (raw.nodes.length > MAX_FLOW_NODES) return refuse("El flujo tiene más de 50 nodos.");
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const node of raw.nodes) {
    if (!isRecord(node) || typeof node.id !== "string") return refuse("Un nodo del flujo no es válido.");
    const id = identifier(node.id, "Un nodo del flujo no es válido.");
    if (seen.has(id)) return refuse("El flujo repite un nodo.");
    seen.add(id);
    ids.push(id);
  }
  const incoming = new Map<string, string[]>(ids.map((id) => [id, []]));
  const outgoing = new Map<string, string[]>(ids.map((id) => [id, []]));
  const edgeKey = new Set<string>();
  for (const edge of raw.edges) {
    if (!isRecord(edge) || !keysAre(edge, ["from", "to"])) return refuse("Una arista del flujo no es válida.");
    const from = identifier(edge.from, "Una arista del flujo no es válida.");
    const to = identifier(edge.to, "Una arista del flujo no es válida.");
    if (!seen.has(from) || !seen.has(to)) return refuse("Una arista apunta a un nodo que no existe.");
    const key = `${from}\0${to}`;
    if (edgeKey.has(key)) return refuse("El flujo repite una arista.");
    edgeKey.add(key);
    incoming.get(to)?.push(from);
    outgoing.get(from)?.push(to);
  }
  if (hasCycle(ids, outgoing)) return refuse("El flujo tiene un ciclo.");
  const ancestors = ancestorsOf(incoming);
  const nodes: FlowNode[] = [];
  const branches = new Set<string>();
  let triggers = 0;
  for (const node of raw.nodes) {
    if (!isRecord(node) || typeof node.kind !== "string") return refuse("Un nodo del flujo no es válido.");
    const id = node.id as string;
    switch (node.kind) {
      case "trigger.manual":
        if (!keysAre(node, ["id", "kind"])) return refuse("El disparador manual no es válido.");
        triggers += 1;
        nodes.push({ id, kind: "trigger.manual" });
        break;
      case "trigger.schedule":
        if (!keysAre(node, ["id", "kind", "cron"])) return refuse(badCron);
        triggers += 1;
        nodes.push({ id, kind: "trigger.schedule", cron: parseCron(node.cron).text });
        break;
      case "trigger.change":
        if (!keysAre(node, ["id", "kind", "watch"])) return refuse(badWatch);
        triggers += 1;
        nodes.push({ id, kind: "trigger.change", watch: parseWatch(node.watch, apps, resources) });
        break;
      case "app.invoke": {
        if (!keysAre(node, ["id", "kind", "appId", "method", "arguments"]))
          return refuse("Una invocación de app no es válida.");
        if (!Array.isArray(node.arguments) || node.arguments.length > MAX_ARGUMENTS)
          return refuse("Una invocación de app no es válida.");
        const appId = identifier(node.appId, "La app de un paso no es válida.");
        if (apps && !apps.has(appId)) return refuse("La app no pertenece a este workspace.");
        nodes.push({
          id,
          kind: "app.invoke",
          appId,
          method: identifier(node.method, "El método de un paso no es válido."),
          arguments: node.arguments.map((item: unknown) => argument(item, ancestors.get(id) ?? new Set())),
        });
        break;
      }
      case "branch": {
        const hasDefault = Object.hasOwn(node, "default");
        if (!keysAre(node, hasDefault ? ["id", "kind", "cases", "default"] : ["id", "kind", "cases"]))
          return refuse(badBranch);
        const successors = outgoing.get(id) ?? [];
        const fallback = hasDefault ? identifier(node.default, badBranch) : undefined;
        if (fallback !== undefined && !successors.includes(fallback)) return refuse(badBranch);
        branches.add(id);
        nodes.push({
          id,
          kind: "branch",
          cases: branchCases(node.cases, ancestors.get(id) ?? new Set(), successors),
          ...(fallback === undefined ? {} : { default: fallback }),
        });
        break;
      }
      case "delay": {
        if (!keysAre(node, ["id", "kind", "minutes"])) return refuse(badDelay);
        const minutes = node.minutes;
        if (
          typeof minutes !== "number" ||
          !Number.isInteger(minutes) ||
          minutes < MIN_DELAY_MINUTES ||
          minutes > MAX_DELAY_MINUTES
        ) {
          return refuse(badDelay);
        }
        nodes.push({ id, kind: "delay", minutes });
        break;
      }
      case "approval":
        if (!keysAre(node, ["id", "kind"])) return refuse("Una aprobación no es válida.");
        nodes.push({ id, kind: "approval" });
        break;
      default:
        return refuse("El flujo tiene un tipo de nodo que esta versión no admite.");
    }
  }
  // After a branch each node has one incoming edge, so that edge alone says whether the step runs or is skipped.
  for (const [id, parents] of incoming) {
    if (parents.length > 1 && [...(ancestors.get(id) ?? [])].some((parent) => branches.has(parent))) {
      return refuse("Un nodo después de una bifurcación no puede tener más de una arista de entrada.");
    }
  }
  const trigger = nodes.find(isTrigger);
  if (triggers !== 1 || !trigger) return refuse("El flujo debe tener un único disparador.");
  const reached = new Set<string>();
  const queue = [trigger.id];
  for (const id of queue) {
    if (reached.has(id)) continue;
    reached.add(id);
    for (const next of outgoing.get(id) ?? []) queue.push(next);
  }
  if (reached.size !== nodes.length) return refuse("Hay un nodo que el disparador no alcanza.");
  const edges = raw.edges as { from: string; to: string }[];
  return { version: FLOW_SPEC_VERSION, nodes, edges: edges.map((edge) => ({ from: edge.from, to: edge.to })) };
}

/** One topological order. Predecessors have a lower index, so a run can take the steps in this order. */
export function executionOrder(spec: FlowSpec): string[] {
  const index = new Map(spec.nodes.map((node, position) => [node.id, position]));
  const indegree = new Map(spec.nodes.map((node) => [node.id, 0]));
  const outgoing = new Map<string, string[]>(spec.nodes.map((node) => [node.id, []]));
  for (const edge of spec.edges) {
    indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1);
    outgoing.get(edge.from)?.push(edge.to);
  }
  const ready = spec.nodes.filter((node) => indegree.get(node.id) === 0).map((node) => node.id);
  const order: string[] = [];
  while (ready.length > 0) {
    ready.sort((left, right) => (index.get(left) ?? 0) - (index.get(right) ?? 0));
    const id = ready.shift();
    if (id === undefined) break;
    order.push(id);
    for (const next of outgoing.get(id) ?? []) {
      const left = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, left);
      if (left === 0) ready.push(next);
    }
  }
  return order;
}

export type FlowLink =
  | { upstreamAppId: string; downstreamAppId: string }
  | { upstreamResourceId: string; downstreamAppId: string };

/** Each invoked or watched source links to the downstream invocations that it reaches. */
export function flowLinks(spec: FlowSpec): FlowLink[] {
  const kind = new Map(spec.nodes.map((node) => [node.id, node]));
  const incoming = new Map<string, string[]>(spec.nodes.map((node) => [node.id, []]));
  for (const edge of spec.edges) incoming.get(edge.to)?.push(edge.from);
  const ancestors = ancestorsOf(incoming);
  const links: FlowLink[] = [];
  for (const node of spec.nodes) {
    if (node.kind !== "app.invoke") continue;
    for (const ancestor of ancestors.get(node.id) ?? []) {
      const earlier = kind.get(ancestor);
      if (earlier?.kind === "app.invoke") {
        links.push({ upstreamAppId: earlier.appId, downstreamAppId: node.appId });
      } else if (earlier?.kind === "trigger.change") {
        links.push(
          earlier.watch.kind === "sqlite"
            ? { upstreamAppId: earlier.watch.appId, downstreamAppId: node.appId }
            : { upstreamResourceId: earlier.watch.resourceId, downstreamAppId: node.appId },
        );
      }
    }
  }
  return links;
}

/** RFC 6901. A missing path is `undefined`. `null` is a value and is returned. */
export function jsonPointer(document: JsonValue, path: string): JsonValue | undefined {
  if (path === "") return document;
  let current: JsonValue = document;
  for (const raw of path.slice(1).split("/")) {
    const token = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (Array.isArray(current)) {
      if (!/^(0|[1-9]\d*)$/.test(token)) return undefined;
      const index = Number(token);
      if (!Object.hasOwn(current, index)) return undefined;
      const next = current[index];
      if (next === undefined) return undefined;
      current = next;
      continue;
    }
    if (typeof current === "object" && current !== null) {
      if (!Object.hasOwn(current, token)) return undefined;
      const next = current[token];
      if (next === undefined) return undefined;
      current = next;
      continue;
    }
    return undefined;
  }
  return current;
}

/** The value a reference points at, or `undefined` when its document or its path is missing. */
export function resolveReference(
  item: FlowReference,
  input: JsonValue,
  outputs: ReadonlyMap<string, JsonValue>,
): JsonValue | undefined {
  const document = item.source === "input" ? input : outputs.get(item.node);
  return document === undefined ? undefined : jsonPointer(document, item.pointer);
}

/** The arguments of one `app.invoke`, or `undefined` when a pointer does not resolve. */
export function resolveArguments(
  node: InvokeNode,
  input: JsonValue,
  outputs: ReadonlyMap<string, JsonValue>,
): JsonValue[] | undefined {
  const args: JsonValue[] = [];
  for (const item of node.arguments) {
    const value = "constant" in item ? item.constant : resolveReference(item, input, outputs);
    if (value === undefined) return undefined;
    args.push(value);
  }
  return args;
}

const sameJson = (left: JsonValue, right: JsonValue): boolean => {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => sameJson(item, right[index] as JsonValue))
    );
  }
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null) return false;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && sameJson(left[key] as JsonValue, right[key] as JsonValue))
  );
};

/**
 * Whether one comparison holds. A value that is not there holds nothing but `exists`, and an order compares two
 * numbers only, so a missing or mistyped value is never an accident of coercion.
 */
function holds(item: BranchCase, found: JsonValue | undefined): boolean {
  if (found === undefined) return false;
  if (item.compare === "exists") return true;
  const value = item.value as JsonValue;
  switch (item.compare) {
    case "equals":
      return sameJson(found, value);
    case "not_equals":
      return !sameJson(found, value);
    case "less_than":
      return typeof found === "number" && typeof value === "number" && found < value;
    case "greater_than":
      return typeof found === "number" && typeof value === "number" && found > value;
  }
}

/** The edge that a branch follows: the first case that holds, else its default, else none. */
export function chooseEdge(
  node: BranchNode,
  input: JsonValue,
  outputs: ReadonlyMap<string, JsonValue>,
): string | undefined {
  for (const item of node.cases) {
    if (holds(item, resolveReference(item.read, input, outputs))) return item.to;
  }
  return node.default;
}
