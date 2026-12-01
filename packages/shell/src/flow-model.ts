/**
 * The canvas's model of a flow. The canvas edits a FlowSpec of version 1 and nothing else: positions live beside it,
 * because the kernel refuses any key a node does not define. The kernel validates the spec on save. This module only
 * places the kernel's message next to the node it is about.
 */
import type {
  BranchCase,
  Comparison,
  FlowArgument,
  FlowNode,
  FlowReference,
  FlowSpec,
} from "../../kernel/src/flow-spec.ts";
import type { IconName } from "./ui/icons.ts";

export type { BranchCase, Comparison, FlowArgument, FlowNode, FlowReference, FlowSpec };
export type NodeKind = FlowNode["kind"];
export type Point = { x: number; y: number };
/**
 * A flow on the canvas: the spec the kernel saves, and where each node sits for this viewer. Every dictionary keyed by
 * a node id is a Map, because an id such as `__proto__` is valid in the kernel and breaks a plain object.
 */
export type Canvas = { spec: FlowSpec; positions: ReadonlyMap<string, Point>; drafts?: Drafts };
type Positions = Canvas["positions"];
/**
 * What the owner typed in a field that does not hold a valid value yet, by node id and then by field: `minutes`,
 * `arguments.0`, `cases.1.value`. The spec keeps the last valid value, so a draft blocks saving until it is fixed or
 * discarded.
 */
export type FieldDraft = { text: string; type?: ConstantType; error: string };
export type Drafts = ReadonlyMap<string, ReadonlyMap<string, FieldDraft>>;
export type FlowApp = { id: string; name: string; methods?: { name: string; params: string[] }[] };

export const NODE_WIDTH = 216;
export const NODE_HEIGHT = 72;
const GAP_X = 32;
const GAP_Y = 64;
export const PADDING = 24;
/** One press of an arrow key, and one press with Shift. */
export const STEP = 16;
export const BIG_STEP = 64;
const MAX_ID = 64;
export const MIN_DELAY = 1;
export const MAX_DELAY = 30 * 24 * 60;

type KindInfo = { label: string; icon: IconName; trigger: boolean };
export const kinds: Record<NodeKind, KindInfo> = {
  "trigger.manual": { label: "Disparo manual", icon: "play", trigger: true },
  "trigger.schedule": { label: "Horario", icon: "calendar-clock", trigger: true },
  "trigger.change": { label: "Cambio de datos", icon: "zap", trigger: true },
  "app.invoke": { label: "Llamar a una app", icon: "blocks", trigger: false },
  branch: { label: "Bifurcación", icon: "git-branch", trigger: false },
  delay: { label: "Espera", icon: "hourglass", trigger: false },
  approval: { label: "Aprobación", icon: "user-check", trigger: false },
};
export const triggerKinds = ["trigger.manual", "trigger.schedule", "trigger.change"] as const;
export const stepKinds = ["app.invoke", "branch", "delay", "approval"] as const;
export const isTriggerKind = (kind: NodeKind) => kinds[kind].trigger;

export const comparisons: { value: Comparison; label: string }[] = [
  { value: "equals", label: "es igual a" },
  { value: "not_equals", label: "no es igual a" },
  { value: "less_than", label: "es menor que" },
  { value: "greater_than", label: "es mayor que" },
  { value: "exists", label: "existe" },
];

const idStem: Record<NodeKind, string> = {
  "trigger.manual": "inicio",
  "trigger.schedule": "horario",
  "trigger.change": "cambio",
  "app.invoke": "app",
  branch: "bifurcacion",
  delay: "espera",
  approval: "aprobacion",
};

/** The first free id for a new node of this kind: `app`, then `app-2`, and so on. */
export function nextId(spec: FlowSpec, kind: NodeKind): string {
  const taken = new Set(spec.nodes.map((node) => node.id));
  const stem = idStem[kind];
  if (!taken.has(stem)) return stem;
  let n = 2;
  while (taken.has(`${stem}-${n}`)) n += 1;
  return `${stem}-${n}`;
}

/** A new node of one kind, with the defaults the panel starts from. */
export function blankNode(kind: NodeKind, id: string): FlowNode {
  switch (kind) {
    case "trigger.manual":
      return { id, kind };
    case "trigger.schedule":
      return { id, kind, cron: "0 9 * * 1-5" };
    case "trigger.change":
      return { id, kind, watch: { kind: "kv", resourceId: "", keys: ["items"] } };
    case "app.invoke":
      return { id, kind, appId: "", method: "", arguments: [] };
    case "branch":
      return { id, kind, cases: [] };
    case "delay":
      return { id, kind, minutes: 5 };
    case "approval":
      return { id, kind };
  }
}

/** A new flow: one manual trigger, which the kernel accepts on its own. */
export const emptySpec = (): FlowSpec => ({ version: 1, nodes: [blankNode("trigger.manual", "inicio")], edges: [] });

const incomingOf = (spec: FlowSpec) => {
  const map = new Map<string, string[]>(spec.nodes.map((node) => [node.id, []]));
  for (const edge of spec.edges) map.get(edge.to)?.push(edge.from);
  return map;
};

/** The ids a node can read from: every node with a path to it. */
export function ancestors(spec: FlowSpec, id: string): Set<string> {
  const incoming = incomingOf(spec);
  const found = new Set<string>();
  const queue = [...(incoming.get(id) ?? [])];
  for (const next of queue) {
    if (found.has(next)) continue;
    found.add(next);
    queue.push(...(incoming.get(next) ?? []));
  }
  return found;
}

export const successors = (spec: FlowSpec, id: string) =>
  spec.edges.filter((edge) => edge.from === id).map((edge) => edge.to);

/** Each node's layer is its longest path from a root, so every edge points down. Layers are centred on the widest. */
export function layout(spec: FlowSpec): Map<string, Point> {
  const incoming = incomingOf(spec);
  const depth = new Map<string, number>();
  const visiting = new Set<string>();
  const depthOf = (id: string): number => {
    const known = depth.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const parents = incoming.get(id) ?? [];
    const value = parents.length ? Math.max(...parents.map((parent) => depthOf(parent) + 1)) : 0;
    visiting.delete(id);
    depth.set(id, value);
    return value;
  };
  const layers = Map.groupBy(spec.nodes, (node) => depthOf(node.id));
  const widest = Math.max(1, ...[...layers.values()].map((layer) => layer.length));
  const positions = new Map<string, Point>();
  for (const [row, layer] of layers) {
    const offset = ((widest - layer.length) * (NODE_WIDTH + GAP_X)) / 2;
    layer.forEach(({ id }, column) => {
      positions.set(id, {
        x: PADDING + offset + column * (NODE_WIDTH + GAP_X),
        y: PADDING + row * (NODE_HEIGHT + GAP_Y),
      });
    });
  }
  return positions;
}

/** The saved positions of nodes that still exist, over the computed layout for the rest. */
export function placeNodes(spec: FlowSpec, saved: Positions | undefined): Map<string, Point> {
  const positions = layout(spec);
  for (const node of spec.nodes) {
    const point = saved?.get(node.id);
    if (point) positions.set(node.id, point);
  }
  return positions;
}

const isPoint = (value: unknown): value is Point =>
  typeof value === "object" &&
  value !== null &&
  Number.isFinite((value as Point).x) &&
  Number.isFinite((value as Point).y);

/** A layout as this viewer's browser stores it: an object of points by node id. */
export const serializeLayout = (positions: Positions) => JSON.stringify(Object.fromEntries(positions));

/** The points of a stored layout, or `undefined` when it is not one. JSON.parse keeps `__proto__` as an own key. */
export function parseLayout(raw: string): Map<string, Point> | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    return new Map(Object.entries(value).filter((entry): entry is [string, Point] => isPoint(entry[1])));
  } catch {
    return undefined;
  }
}

const overlaps = (a: Point, b: Point) =>
  Math.abs(a.x - b.x) < NODE_WIDTH + GAP_X / 2 && Math.abs(a.y - b.y) < NODE_HEIGHT + GAP_Y / 2;

/** The first spot at or to the right of `near` that no node covers. */
export function freeSpot(positions: Positions, near: Point): Point {
  const taken = [...positions.values()];
  let spot = near;
  while (taken.some((point) => overlaps(point, spot))) spot = { x: spot.x + NODE_WIDTH + GAP_X, y: spot.y };
  return spot;
}

/** How far an arrow key moves the focused node. Any other key moves nothing. */
export function keyMove(key: string, shift: boolean): Point | undefined {
  const step = shift ? BIG_STEP : STEP;
  switch (key) {
    case "ArrowUp":
      return { x: 0, y: -step };
    case "ArrowDown":
      return { x: 0, y: step };
    case "ArrowLeft":
      return { x: -step, y: 0 };
    case "ArrowRight":
      return { x: step, y: 0 };
    default:
      return undefined;
  }
}

export function moveNode(canvas: Canvas, id: string, by: Point): Canvas {
  const at = canvas.positions.get(id);
  if (!at) return canvas;
  const next = { x: Math.max(0, at.x + by.x), y: Math.max(0, at.y + by.y) };
  return { ...canvas, positions: new Map(canvas.positions).set(id, next) };
}

/** Adds a node. A step added after another node is connected from it and placed below it. */
export function addNode(canvas: Canvas, kind: NodeKind, wanted?: string): { canvas: Canvas; id: string } {
  const id = nextId(canvas.spec, kind);
  // A node that is gone, such as one just deleted, connects nothing.
  const after = canvas.spec.nodes.some((node) => node.id === wanted) ? wanted : undefined;
  const parent = after === undefined ? undefined : canvas.positions.get(after);
  const lowest = Math.max(PADDING - NODE_HEIGHT - GAP_Y, ...[...canvas.positions.values()].map((point) => point.y));
  const near = parent
    ? { x: parent.x, y: parent.y + NODE_HEIGHT + GAP_Y }
    : { x: PADDING, y: lowest + NODE_HEIGHT + GAP_Y };
  const spec: FlowSpec = {
    ...canvas.spec,
    nodes: [...canvas.spec.nodes, blankNode(kind, id)],
    edges: after === undefined ? canvas.spec.edges : [...canvas.spec.edges, { from: after, to: id }],
  };
  const positions = new Map(canvas.positions).set(id, freeSpot(canvas.positions, near));
  return { canvas: { ...canvas, spec, positions }, id };
}

/** Swaps the kind of the flow's trigger and keeps its id and its edges. */
export function setTrigger(canvas: Canvas, kind: (typeof triggerKinds)[number]): Canvas {
  const nodes = canvas.spec.nodes.map((node) => (isTriggerKind(node.kind) ? blankNode(kind, node.id) : node));
  return { ...canvas, spec: { ...canvas.spec, nodes } };
}

export const replaceNode = (canvas: Canvas, node: FlowNode): Canvas => ({
  ...canvas,
  spec: { ...canvas.spec, nodes: canvas.spec.nodes.map((item) => (item.id === node.id ? node : item)) },
});

/** A branch forgets the cases and the default that pointed along an edge that is gone. */
function pruneBranches(spec: FlowSpec): FlowSpec {
  const nodes = spec.nodes.map((node) => {
    if (node.kind !== "branch") return node;
    const targets = successors(spec, node.id);
    const { default: fallback, ...rest } = node;
    return {
      ...rest,
      cases: node.cases.filter((item) => targets.includes(item.to)),
      ...(fallback !== undefined && targets.includes(fallback) ? { default: fallback } : {}),
    };
  });
  return { ...spec, nodes };
}

/** The canvas with `spec` pruned, and the drafts of each dropped case dropped too, so later drafts keep their case. */
function pruned(canvas: Canvas, spec: FlowSpec): Canvas {
  let next: Canvas = { ...canvas, spec: pruneBranches(spec) };
  for (const node of spec.nodes) {
    if (node.kind !== "branch") continue;
    const targets = successors(spec, node.id);
    const dropped = node.cases.flatMap((item, index) => (targets.includes(item.to) ? [] : [index]));
    for (const index of dropped.reverse()) next = shiftDrafts(next, node.id, "cases", index);
  }
  return next;
}

export function removeNode(canvas: Canvas, id: string): Canvas {
  const positions = new Map(canvas.positions);
  positions.delete(id);
  const drafts = new Map(canvas.drafts);
  drafts.delete(id);
  return pruned(
    { ...canvas, positions, drafts },
    {
      ...canvas.spec,
      nodes: canvas.spec.nodes.filter((node) => node.id !== id),
      edges: canvas.spec.edges.filter((edge) => edge.from !== id && edge.to !== id),
    },
  );
}

/** Connects two nodes, or says in Spanish why not. The kernel still checks the graph on save. */
export function connect(canvas: Canvas, from: string, to: string): Canvas | string {
  if (from === to) return "Un paso no puede ir a sí mismo.";
  if (canvas.spec.edges.some((edge) => edge.from === from && edge.to === to)) return "Esos pasos ya están conectados.";
  const target = canvas.spec.nodes.find((node) => node.id === to);
  if (target && isTriggerKind(target.kind)) return "El disparador no puede tener un paso antes.";
  if (ancestors(canvas.spec, from).has(to)) return "Esa conexión crearía un ciclo.";
  return { ...canvas, spec: { ...canvas.spec, edges: [...canvas.spec.edges, { from, to }] } };
}

export function disconnect(canvas: Canvas, from: string, to: string): Canvas {
  return pruned(canvas, {
    ...canvas.spec,
    edges: canvas.spec.edges.filter((edge) => edge.from !== from || edge.to !== to),
  });
}

/** Why a new node id is refused, in Spanish, or `undefined` when it is free and valid. */
export function idProblem(spec: FlowSpec, current: string, next: string): string | undefined {
  if (!next.trim()) return "Escribe un nombre.";
  if (next.length > MAX_ID) return "Usa 64 caracteres o menos.";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the kernel refuses control characters in an id.
  if (/[\u0000-\u001f\u007f-\u009f]/u.test(next)) return "Quita los caracteres de control.";
  if (next !== current && spec.nodes.some((node) => node.id === next)) return "Ya hay un paso con ese nombre.";
  return undefined;
}

const renameReference = (item: FlowReference, from: string, to: string): FlowReference =>
  item.source === "node" && item.node === from ? { ...item, node: to } : item;

/** Renames a node and every edge, case, default, reference, and position that names it. */
export function renameNode(canvas: Canvas, from: string, to: string): Canvas {
  const swap = (id: string) => (id === from ? to : id);
  const nodes = canvas.spec.nodes.map((node): FlowNode => {
    const id = swap(node.id);
    switch (node.kind) {
      case "app.invoke":
        return {
          ...node,
          id,
          arguments: node.arguments.map((item) => ("constant" in item ? item : renameReference(item, from, to))),
        };
      case "branch": {
        const { default: fallback, ...rest } = node;
        return {
          ...rest,
          id,
          cases: node.cases.map((item) => ({ ...item, read: renameReference(item.read, from, to), to: swap(item.to) })),
          ...(fallback === undefined ? {} : { default: swap(fallback) }),
        };
      }
      default:
        return { ...node, id };
    }
  });
  const positions = new Map([...canvas.positions].map(([id, point]) => [swap(id), point]));
  const drafts = new Map([...(canvas.drafts ?? [])].map(([id, fields]) => [swap(id), fields]));
  return {
    drafts,
    spec: {
      ...canvas.spec,
      nodes,
      edges: canvas.spec.edges.map((edge) => ({ from: swap(edge.from), to: swap(edge.to) })),
    },
    positions,
  };
}

/** How the panel edits a constant: as text, a number, yes or no, or raw JSON. */
export type ConstantType = "text" | "number" | "boolean" | "json";
export const constantTypes: { value: ConstantType; label: string }[] = [
  { value: "text", label: "Texto" },
  { value: "number", label: "Número" },
  { value: "boolean", label: "Sí o no" },
  { value: "json", label: "JSON" },
];

export function constantDraft(value: unknown): { type: ConstantType; text: string } {
  if (typeof value === "string") return { type: "text", text: value };
  if (typeof value === "number") return { type: "number", text: String(value) };
  if (typeof value === "boolean") return { type: "boolean", text: String(value) };
  return { type: "json", text: JSON.stringify(value ?? null) };
}

export type Json = Extract<FlowArgument, { constant: unknown }>["constant"];

/** The JSON value the owner typed, or `undefined` when the text is not one of that type. */
export function constantValue(type: ConstantType, text: string): Json | undefined {
  switch (type) {
    case "text":
      return text;
    case "number": {
      const value = Number(text.trim().replace(",", "."));
      return text.trim() && Number.isFinite(value) ? value : undefined;
    }
    case "boolean":
      return text === "true" ? true : text === "false" ? false : undefined;
    case "json":
      try {
        return JSON.parse(text) as Json;
      } catch {
        return undefined;
      }
  }
}

const validPointer = (pointer: string) =>
  pointer === "" ||
  (pointer.startsWith("/") &&
    pointer.length <= MAX_ID &&
    pointer
      .slice(1)
      .split("/")
      .every((token) => !/~(?!0|1)/.test(token)));

const badReference = (item: FlowReference, readable: ReadonlySet<string>) =>
  !validPointer(item.pointer) || (item.source === "node" && !readable.has(item.node));

const fiveFields = (cron: string) => cron.trim().split(/[ \t]+/).length === 5 && !/[^0-9*,/\- \t]/.test(cron);

function unreachable(spec: FlowSpec): string[] {
  const trigger = spec.nodes.find((node) => isTriggerKind(node.kind));
  if (!trigger) return [];
  const reached = new Set<string>();
  const queue = [trigger.id];
  for (const id of queue) {
    if (reached.has(id)) continue;
    reached.add(id);
    queue.push(...successors(spec, id));
  }
  return spec.nodes.filter((node) => !reached.has(node.id)).map((node) => node.id);
}

/**
 * Where the kernel's refusal belongs. The kernel names no node, so this finds the nodes its message is about: the
 * nodes of that kind with the defect it names, or the only node of that kind. An empty list is a flow-level error.
 */
export function blame(spec: FlowSpec, message: string, apps: ReadonlySet<string>): string[] {
  const of = <K extends NodeKind>(...wanted: K[]) =>
    spec.nodes.filter((node): node is Extract<FlowNode, { kind: K }> => wanted.includes(node.kind as K));
  const pick = <N extends FlowNode>(candidates: N[], defect: (node: N) => boolean) => {
    const narrowed = candidates.filter(defect);
    if (narrowed.length) return narrowed.map((node) => node.id);
    return candidates.length === 1 ? candidates.map((node) => node.id) : [];
  };
  const all = () => true;
  switch (message) {
    case "El horario debe ser una expresión cron UTC de cinco campos.":
      return pick(of("trigger.schedule"), (node) => !fiveFields(node.cron));
    case "El disparador de cambios no es válido.":
    case "El recurso kv no pertenece a este workspace.":
      return pick(of("trigger.change"), (node) =>
        node.watch.kind === "kv" ? !node.watch.resourceId || !node.watch.keys.length : !node.watch.tables.length,
      );
    case "La app no pertenece a este workspace.":
      return pick(of("app.invoke", "trigger.change"), (node) =>
        node.kind === "app.invoke"
          ? !apps.has(node.appId)
          : node.watch.kind === "sqlite" && !apps.has(node.watch.appId),
      );
    case "Una invocación de app no es válida.":
      return pick(of("app.invoke"), all);
    case "La app de un paso no es válida.":
      return pick(of("app.invoke"), (node) => !node.appId);
    case "El método de un paso no es válido.":
      return pick(of("app.invoke"), (node) => !node.method || node.method.length > MAX_ID);
    // A reference is checked the same way in an argument and in a branch case, so either can draw these.
    case "Un argumento apunta a un nodo que no existe.":
    case "Un argumento apunta a un nodo que no es predecesor.":
    case "Un argumento tiene un puntero JSON no válido.":
      return of("app.invoke", "branch")
        .filter((node) => {
          const readable = ancestors(spec, node.id);
          return node.kind === "app.invoke"
            ? node.arguments.some((item) => !("constant" in item) && badReference(item, readable))
            : node.cases.some((item) => badReference(item.read, readable));
        })
        .map((node) => node.id);
    case "Un argumento constante no es JSON.":
    case "Un argumento del flujo no es válido.":
      return pick(of("app.invoke"), all);
    case "Una bifurcación no es válida.":
      return pick(of("branch"), (node) => {
        const targets = successors(spec, node.id);
        const readable = ancestors(spec, node.id);
        return (
          node.cases.length === 0 ||
          (node.default !== undefined && !targets.includes(node.default)) ||
          node.cases.some(
            (item) =>
              !targets.includes(item.to) ||
              badReference(item.read, readable) ||
              (item.compare !== "exists" && item.value === undefined) ||
              ((item.compare === "less_than" || item.compare === "greater_than") && typeof item.value !== "number"),
          )
        );
      });
    case "La espera debe durar de 1 minuto a 30 días.":
      return pick(
        of("delay"),
        (node) => !Number.isInteger(node.minutes) || node.minutes < MIN_DELAY || node.minutes > MAX_DELAY,
      );
    case "Una aprobación no es válida.":
      return pick(of("approval"), all);
    case "El disparador manual no es válido.":
      return pick(of("trigger.manual"), all);
    case "El flujo debe tener un único disparador.": {
      const triggers = spec.nodes.filter((node) => isTriggerKind(node.kind));
      return triggers.length > 1 ? triggers.map((node) => node.id) : [];
    }
    case "Hay un nodo que el disparador no alcanza.":
      return unreachable(spec);
    case "Un nodo después de una bifurcación no puede tener más de una arista de entrada.": {
      const incoming = incomingOf(spec);
      const branches = new Set(of("branch").map((node) => node.id));
      return spec.nodes
        .filter(
          (node) =>
            (incoming.get(node.id)?.length ?? 0) > 1 && [...ancestors(spec, node.id)].some((id) => branches.has(id)),
        )
        .map((node) => node.id);
    }
    case "El flujo tiene un ciclo.":
      return spec.nodes.filter((node) => ancestors(spec, node.id).has(node.id)).map((node) => node.id);
    case "El flujo repite un nodo.": {
      const seen = new Set<string>();
      return spec.nodes.flatMap((node) => {
        if (!seen.has(node.id)) {
          seen.add(node.id);
          return [];
        }
        return [node.id];
      });
    }
    default:
      return [];
  }
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function delayLabel(minutes: number): string {
  if (!Number.isInteger(minutes) || minutes < 1) return plural(minutes, "minuto", "minutos");
  if (minutes % (24 * 60) === 0) return plural(minutes / (24 * 60), "día", "días");
  if (minutes % 60 === 0) return plural(minutes / 60, "hora", "horas");
  return plural(minutes, "minuto", "minutos");
}

/** The one line under a node's title on the canvas. */
export function nodeSummary(node: FlowNode, apps: readonly FlowApp[]): string {
  switch (node.kind) {
    case "trigger.manual":
      return "Cuando lo ejecutas";
    case "trigger.schedule":
      return `Cron UTC ${node.cron}`;
    case "trigger.change":
      return node.watch.kind === "kv"
        ? `Claves: ${node.watch.keys.join(", ")}`
        : `Tablas: ${node.watch.tables.join(", ")}`;
    case "app.invoke": {
      const app =
        apps.find((item) => item.id === node.appId)?.name ?? (node.appId ? "App sin nombre" : "Elige una app");
      return node.method ? `${app} · ${node.method}` : app;
    }
    case "branch":
      return node.cases.length ? plural(node.cases.length, "caso", "casos") : "Sin casos";
    case "delay":
      return `Espera ${delayLabel(node.minutes)}`;
    case "approval":
      return "Espera tu decisión";
  }
}

/** The words on an edge that leaves a branch: the cases that follow it, and whether it is the default. */
export function edgeLabel(spec: FlowSpec, from: string, to: string): string | undefined {
  const node = spec.nodes.find((item) => item.id === from);
  if (node?.kind !== "branch") return undefined;
  const words = node.cases.flatMap((item, index) => (item.to === to ? [`Caso ${index + 1}`] : []));
  if (node.default === to) words.push("Si no");
  return words.length ? words.join(" · ") : "Sin caso";
}

export type StateTone = "neutral" | "primary" | "success" | "warning" | "destructive";
export type StateInfo = { label: string; icon: IconName; tone: StateTone };

/** A step's state as a word and an icon, never as a colour alone. */
export const stepStates: Record<string, StateInfo> = {
  ready: { label: "Pendiente", icon: "circle", tone: "neutral" },
  started: { label: "En curso", icon: "loader-circle", tone: "primary" },
  waiting: { label: "En espera", icon: "clock", tone: "warning" },
  skipped: { label: "Omitido", icon: "ban", tone: "neutral" },
  done: { label: "Hecho", icon: "circle-check", tone: "success" },
  failed: { label: "Falló", icon: "circle-x", tone: "destructive" },
  unknown: { label: "Resultado desconocido", icon: "triangle-alert", tone: "warning" },
};

export const runStates: Record<string, StateInfo> = {
  active: { label: "En curso", icon: "loader-circle", tone: "primary" },
  waiting: { label: "En espera", icon: "clock", tone: "warning" },
  paused: { label: "En pausa", icon: "circle-dot", tone: "neutral" },
  blocked: { label: "Necesita tu decisión", icon: "triangle-alert", tone: "warning" },
  done: { label: "Terminada", icon: "circle-check", tone: "success" },
  failed: { label: "Falló", icon: "circle-x", tone: "destructive" },
};

export const stateOf = (table: Record<string, StateInfo>, state: string): StateInfo =>
  (Object.hasOwn(table, state) ? table[state] : undefined) ?? { label: state, icon: "circle", tone: "neutral" };

/** A run that can still change, so its view refreshes. */
export const runIsOpen = (state: string) => state === "active" || state === "waiting" || state === "paused";

export const triggerLabels: Record<string, string> = {
  "trigger.manual": "Manual",
  "trigger.schedule": "Horario",
  "trigger.change": "Cambio de datos",
};

/** The draft of one field, or `undefined` when the field holds a valid value. */
export const draftOf = (canvas: Canvas, nodeId: string, field: string) => canvas.drafts?.get(nodeId)?.get(field);

/** Sets or clears the draft of one field. */
export function setDraft(canvas: Canvas, nodeId: string, field: string, draft: FieldDraft | undefined): Canvas {
  const fields = new Map(canvas.drafts?.get(nodeId));
  if (draft) fields.set(field, draft);
  else fields.delete(field);
  const drafts = new Map(canvas.drafts);
  if (fields.size) drafts.set(nodeId, fields);
  else drafts.delete(nodeId);
  return { ...canvas, drafts };
}

/**
 * After the item at `removed` of a positional list (`arguments`, `cases`) is removed, its drafts go and the drafts of
 * the items after it move up one place.
 */
export function shiftDrafts(canvas: Canvas, nodeId: string, list: string, removed: number): Canvas {
  const current = canvas.drafts?.get(nodeId);
  if (!current) return canvas;
  const pattern = new RegExp(`^${list}\\.(\\d+)(.*)$`, "u");
  const fields = new Map<string, FieldDraft>();
  for (const [field, draft] of current) {
    const match = field.match(pattern);
    const index = match ? Number(match[1]) : undefined;
    if (index === undefined) fields.set(field, draft);
    else if (index > removed) fields.set(`${list}.${index - 1}${match?.[2] ?? ""}`, draft);
    else if (index < removed) fields.set(field, draft);
  }
  const drafts = new Map(canvas.drafts);
  if (fields.size) drafts.set(nodeId, fields);
  else drafts.delete(nodeId);
  return { ...canvas, drafts };
}

/** The nodes with a draft, each with the message its node shows. */
export function invalidDrafts(canvas: Canvas): Map<string, string> {
  const nodes = new Set(canvas.spec.nodes.map((node) => node.id));
  return new Map(
    [...(canvas.drafts ?? [])]
      .filter(([id, fields]) => fields.size && nodes.has(id))
      .map(([id]) => [id, "Corrige o descarta el valor no válido de este paso."]),
  );
}

/** Drops the drafts of one node, or of every node, so each field shows the value the spec keeps. */
export function discardDrafts(canvas: Canvas, nodeId?: string): Canvas {
  if (nodeId === undefined) return { ...canvas, drafts: new Map() };
  const drafts = new Map(canvas.drafts);
  drafts.delete(nodeId);
  return { ...canvas, drafts };
}
