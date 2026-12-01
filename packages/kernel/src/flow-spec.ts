import type { JsonValue } from "@ag-os/protocol";
import { parseJsonValue, StoreInputError } from "@ag-os/protocol";

/** Version 1 of a FlowSpec. ADR 0020. The kernel refuses every other version and every other node kind. */
export const FLOW_SPEC_VERSION = 1;
export const MAX_FLOW_NODES = 50;
const MAX_ARGUMENTS = 32;
const MAX_ID = 64;

export type FlowArgument =
  | { constant: JsonValue }
  | { source: "input"; pointer: string }
  | { source: "node"; node: string; pointer: string };

export type TriggerNode = { id: string; kind: "trigger.manual" };
export type InvokeNode = {
  id: string;
  kind: "app.invoke";
  appId: string;
  method: string;
  arguments: FlowArgument[];
};
export type FlowNode = TriggerNode | InvokeNode;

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

const argument = (value: unknown, predecessors: ReadonlySet<string>): FlowArgument => {
  if (!isRecord(value)) return refuse("Un argumento del flujo no es válido.");
  if (keysAre(value, ["constant"])) {
    const parsed = parseJsonValue(value.constant);
    if (!parsed.ok) return refuse("Un argumento constante no es JSON.");
    return { constant: parsed.value };
  }
  if (keysAre(value, ["source", "pointer"]) && value.source === "input") {
    return { source: "input", pointer: pointer(value.pointer) };
  }
  if (keysAre(value, ["source", "node", "pointer"]) && value.source === "node") {
    const node = identifier(value.node, "Un argumento apunta a un nodo que no existe.");
    if (!predecessors.has(node)) return refuse("Un argumento apunta a un nodo que no es predecesor.");
    return { source: "node", node, pointer: pointer(value.pointer) };
  }
  return refuse("Un argumento del flujo no es válido.");
};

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
export function parseFlowSpec(raw: unknown, apps?: ReadonlySet<string>): FlowSpec {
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
      default:
        return refuse("El flujo tiene un tipo de nodo que esta versión no admite.");
    }
  }
  if (triggers !== 1) return refuse("El flujo debe tener un único disparador manual.");
  const trigger = nodes.find((node) => node.kind === "trigger.manual");
  if (!trigger) return refuse("El flujo debe tener un único disparador manual.");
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

/**
 * Each earlier invoked App links to each later `app.invoke` the graph reaches. A trigger is not an App, and nothing
 * links back to an earlier App.
 */
export function flowLinks(spec: FlowSpec): { upstreamAppId: string; downstreamAppId: string }[] {
  const kind = new Map(spec.nodes.map((node) => [node.id, node]));
  const incoming = new Map<string, string[]>(spec.nodes.map((node) => [node.id, []]));
  for (const edge of spec.edges) incoming.get(edge.to)?.push(edge.from);
  const ancestors = ancestorsOf(incoming);
  const links: { upstreamAppId: string; downstreamAppId: string }[] = [];
  for (const node of spec.nodes) {
    if (node.kind !== "app.invoke") continue;
    for (const ancestor of ancestors.get(node.id) ?? []) {
      const earlier = kind.get(ancestor);
      if (earlier?.kind !== "app.invoke") continue;
      links.push({ upstreamAppId: earlier.appId, downstreamAppId: node.appId });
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

/** The arguments of one `app.invoke`, or `undefined` when a pointer does not resolve. */
export function resolveArguments(
  node: InvokeNode,
  input: JsonValue,
  outputs: ReadonlyMap<string, JsonValue>,
): JsonValue[] | undefined {
  const args: JsonValue[] = [];
  for (const item of node.arguments) {
    if ("constant" in item) {
      args.push(item.constant);
      continue;
    }
    const document = item.source === "input" ? input : outputs.get(item.node);
    if (document === undefined) return undefined;
    const value = jsonPointer(document, item.pointer);
    if (value === undefined) return undefined;
    args.push(value);
  }
  return args;
}
