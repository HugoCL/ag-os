import assert from "node:assert/strict";
import { test } from "node:test";
import { parseFlowSpec } from "../../kernel/src/flow-spec.ts";
import {
  addNode,
  BIG_STEP,
  blame,
  type Canvas,
  connect,
  constantDraft,
  constantValue,
  delayLabel,
  disconnect,
  edgeLabel,
  emptySpec,
  type FlowNode,
  idProblem,
  keyMove,
  layout,
  moveNode,
  NODE_HEIGHT,
  parseLayout,
  placeNodes,
  removeNode,
  renameNode,
  replaceNode,
  STEP,
  serializeLayout,
  setTrigger,
  stateOf,
  stepStates,
} from "./flow-model.ts";

const appId = "0b6c3c55-6b8e-4f6e-9c56-8d1e6bd7e6a1";
const resourceId = "4c0f5d4e-1111-4a6b-9b3e-2f7b8c9d0e1f";
const apps = new Set([appId]);
const fresh = (): Canvas => {
  const spec = emptySpec();
  return { spec, positions: layout(spec) };
};
const node = (canvas: Canvas, id: string) => canvas.spec.nodes.find((item) => item.id === id) as FlowNode;
/** The kernel's own parser: the spec the canvas builds must come back from it unchanged. */
const kernelAccepts = (canvas: Canvas) =>
  assert.deepEqual(parseFlowSpec(canvas.spec, apps, new Set([resourceId])), canvas.spec);
const refusal = (canvas: Canvas) => {
  try {
    parseFlowSpec(canvas.spec, apps, new Set([resourceId]));
  } catch (error) {
    return (error as Error).message;
  }
  return assert.fail("The kernel accepted the spec");
};

/** Ticket 09's flow: read a checklist, branch on its third item, wait a minute, ask, then add an item. */
function ticket09() {
  let canvas = fresh();
  let step = addNode(canvas, "app.invoke", "inicio");
  canvas = replaceNode(step.canvas, { id: "app", kind: "app.invoke", appId, method: "view", arguments: [] });
  canvas = renameNode(canvas, "app", "leer");
  step = addNode(canvas, "branch", "leer");
  canvas = step.canvas;
  step = addNode(canvas, "delay", "bifurcacion");
  canvas = replaceNode(step.canvas, { id: "espera", kind: "delay", minutes: 1 });
  step = addNode(canvas, "approval", "espera");
  canvas = step.canvas;
  step = addNode(canvas, "app.invoke", "aprobacion");
  canvas = replaceNode(step.canvas, {
    id: "app",
    kind: "app.invoke",
    appId,
    method: "add",
    arguments: [{ constant: "Cerrar la mudanza" }],
  });
  step = addNode(canvas, "app.invoke", "bifurcacion");
  canvas = replaceNode(step.canvas, {
    id: "app-2",
    kind: "app.invoke",
    appId,
    method: "add",
    arguments: [{ source: "node", node: "leer", pointer: "/title" }],
  });
  canvas = replaceNode(canvas, {
    id: "bifurcacion",
    kind: "branch",
    cases: [{ read: { source: "node", node: "leer", pointer: "/items/2" }, compare: "exists", to: "espera" }],
    default: "app-2",
  });
  return canvas;
}

test("the canvas builds a FlowSpec the kernel accepts for each node kind, in its exact shape", () => {
  const manual = fresh();
  kernelAccepts(manual);
  assert.deepEqual(manual.spec.nodes, [{ id: "inicio", kind: "trigger.manual" }]);

  const schedule = setTrigger(fresh(), "trigger.schedule");
  assert.deepEqual(schedule.spec.nodes, [{ id: "inicio", kind: "trigger.schedule", cron: "0 9 * * 1-5" }]);
  kernelAccepts(schedule);

  const change = replaceNode(setTrigger(fresh(), "trigger.change"), {
    id: "inicio",
    kind: "trigger.change",
    watch: { kind: "kv", resourceId, keys: ["items"] },
  });
  kernelAccepts(change);
  kernelAccepts(
    replaceNode(change, {
      id: "inicio",
      kind: "trigger.change",
      watch: { kind: "sqlite", appId, tables: ["items"] },
    }),
  );

  const flow = ticket09();
  kernelAccepts(flow);
  assert.deepEqual(node(flow, "leer"), { id: "leer", kind: "app.invoke", appId, method: "view", arguments: [] });
  assert.deepEqual(node(flow, "espera"), { id: "espera", kind: "delay", minutes: 1 });
  assert.deepEqual(node(flow, "aprobacion"), { id: "aprobacion", kind: "approval" });
  const branch = node(flow, "bifurcacion");
  assert.ok(branch.kind === "branch");
  assert.equal("value" in (branch.cases[0] ?? {}), false, "an exists case has no value");
  assert.deepEqual(flow.spec.edges, [
    { from: "inicio", to: "leer" },
    { from: "leer", to: "bifurcacion" },
    { from: "bifurcacion", to: "espera" },
    { from: "espera", to: "aprobacion" },
    { from: "aprobacion", to: "app" },
    { from: "bifurcacion", to: "app-2" },
  ]);

  const compared = replaceNode(flow, {
    id: "bifurcacion",
    kind: "branch",
    cases: [
      { read: { source: "input", pointer: "/n" }, compare: "greater_than", value: 2, to: "espera" },
      { read: { source: "node", node: "leer", pointer: "/title" }, compare: "equals", value: "Mudanza", to: "app-2" },
    ],
  });
  kernelAccepts(compared);
  assert.equal("default" in node(compared, "bifurcacion"), false, "a branch with no default has no default key");
});

test("a step added after a node that is gone is added unconnected", () => {
  const { canvas, id } = addNode(fresh(), "delay", "borrado");
  assert.equal(id, "espera");
  assert.deepEqual(canvas.spec.edges, []);
  assert.ok(canvas.positions.get("espera"));
});

test("removing an edge or a node drops the branch cases and the default that used it", () => {
  const flow = ticket09();
  const cut = disconnect(flow, "bifurcacion", "app-2");
  assert.deepEqual(node(cut, "bifurcacion"), {
    id: "bifurcacion",
    kind: "branch",
    cases: [{ read: { source: "node", node: "leer", pointer: "/items/2" }, compare: "exists", to: "espera" }],
  });
  const removed = removeNode(flow, "espera");
  assert.deepEqual(node(removed, "bifurcacion"), { id: "bifurcacion", kind: "branch", cases: [], default: "app-2" });
  assert.equal(removed.positions.get("espera"), undefined);
  assert.equal(
    removed.spec.edges.some((edge) => edge.from === "espera" || edge.to === "espera"),
    false,
  );
});

test("renaming a step renames its edges, cases, references, and position", () => {
  const flow = ticket09();
  const renamed = renameNode(flow, "leer", "lista");
  kernelAccepts(renamed);
  assert.deepEqual(renamed.positions.get("lista"), flow.positions.get("leer"));
  assert.equal(JSON.stringify(renamed.spec).includes('"leer"'), false);
  assert.equal(idProblem(flow.spec, "leer", "espera"), "Ya hay un paso con ese nombre.");
  assert.equal(idProblem(flow.spec, "leer", ""), "Escribe un nombre.");
  assert.equal(idProblem(flow.spec, "leer", "leer"), undefined);
});

test("connecting refuses a loop, a cycle, and an edge into the trigger, and accepts a new edge", () => {
  const flow = ticket09();
  assert.equal(connect(flow, "leer", "leer"), "Un paso no puede ir a sí mismo.");
  assert.equal(connect(flow, "aprobacion", "leer"), "Esa conexión crearía un ciclo.");
  assert.equal(connect(flow, "leer", "inicio"), "El disparador no puede tener un paso antes.");
  assert.equal(connect(flow, "inicio", "leer"), "Esos pasos ya están conectados.");
  const joined = connect(flow, "leer", "aprobacion");
  assert.ok(typeof joined === "object");
  assert.deepEqual(joined.spec.edges.at(-1), { from: "leer", to: "aprobacion" });
});

test("arrow keys move the focused node, Shift moves it farther, and nothing moves past the edge", () => {
  const flow = ticket09();
  assert.deepEqual(keyMove("ArrowRight", false), { x: STEP, y: 0 });
  assert.deepEqual(keyMove("ArrowDown", true), { x: 0, y: BIG_STEP });
  assert.equal(keyMove("Enter", false), undefined);
  const before = flow.positions.get("leer");
  assert.ok(before);
  const moved = moveNode(flow, "leer", { x: STEP, y: -STEP });
  assert.deepEqual(moved.positions.get("leer"), { x: before.x + STEP, y: before.y - STEP });
  assert.deepEqual(moveNode(flow, "inicio", { x: -10_000, y: -10_000 }).positions.get("inicio"), { x: 0, y: 0 });
  assert.equal(moveNode(flow, "nada", { x: STEP, y: 0 }), flow);
});

test("a computed layout puts each step below every step before it, and a saved position wins", () => {
  const flow = ticket09();
  const placed = layout(flow.spec);
  for (const edge of flow.spec.edges) {
    assert.ok(
      (placed.get(edge.from)?.y ?? 0) + NODE_HEIGHT < (placed.get(edge.to)?.y ?? 0),
      `${edge.from} -> ${edge.to}`,
    );
  }
  const saved = placeNodes(
    flow.spec,
    new Map([
      ["leer", { x: 500, y: 40 }],
      ["gone", { x: 1, y: 1 }],
    ]),
  );
  assert.deepEqual(saved.get("leer"), { x: 500, y: 40 });
  assert.equal(saved.get("gone"), undefined);
  assert.deepEqual(saved.get("espera"), placed.get("espera"));
});

test("the kernel's refusal appears next to the node it is about, and a flow-level one next to none", () => {
  const flow = ticket09();
  const cases: [Canvas, string[]][] = [
    [replaceNode(flow, { id: "espera", kind: "delay", minutes: 0 }), ["espera"]],
    [replaceNode(flow, { id: "bifurcacion", kind: "branch", cases: [] }), ["bifurcacion"]],
    [replaceNode(flow, { id: "app", kind: "app.invoke", appId, method: "", arguments: [] }), ["app"]],
    [replaceNode(flow, { id: "app", kind: "app.invoke", appId: "", method: "add", arguments: [] }), ["app"]],
    [
      replaceNode(flow, {
        id: "leer",
        kind: "app.invoke",
        appId,
        method: "view",
        arguments: [{ source: "node", node: "app", pointer: "" }],
      }),
      ["leer"],
    ],
    [disconnect(flow, "espera", "aprobacion"), ["aprobacion", "app"]],
    [
      replaceNode(setTrigger(flow, "trigger.schedule"), { id: "inicio", kind: "trigger.schedule", cron: "cada día" }),
      ["inicio"],
    ],
    [
      replaceNode(flow, {
        id: "bifurcacion",
        kind: "branch",
        cases: [{ read: { source: "node", node: "leer", pointer: "items/2" }, compare: "exists", to: "espera" }],
      }),
      ["bifurcacion"],
    ],
  ];
  for (const [canvas, expected] of cases) {
    const message = refusal(canvas);
    assert.deepEqual(blame(canvas.spec, message, apps), expected, message);
  }
  assert.deepEqual(
    blame(flow.spec, "La app no pertenece a este workspace.", new Set()),
    ["leer", "app", "app-2"],
    "every step of an App outside the workspace",
  );
  assert.deepEqual(blame(flow.spec, "El flujo tiene más de 50 nodos.", apps), [], "a flow-level refusal");
  assert.deepEqual(blame(flow.spec, "Algo inesperado.", apps), []);
});

test("a constant keeps its type, a bad number or JSON is refused, and every step state has a word and an icon", () => {
  assert.deepEqual(constantDraft("Cerrar"), { type: "text", text: "Cerrar" });
  assert.deepEqual(constantDraft(2), { type: "number", text: "2" });
  assert.deepEqual(constantDraft({ a: 1 }), { type: "json", text: '{"a":1}' });
  assert.equal(constantValue("text", "2"), "2");
  assert.equal(constantValue("number", "2,5"), 2.5);
  assert.equal(constantValue("number", "dos"), undefined);
  assert.equal(constantValue("boolean", "false"), false);
  assert.equal(constantValue("json", "{"), undefined);
  for (const state of ["ready", "started", "waiting", "skipped", "done", "failed", "unknown"]) {
    const info = stateOf(stepStates, state);
    assert.ok(info.label && info.icon, state);
  }
  assert.equal(new Set(Object.values(stepStates).map(({ icon }) => icon)).size, 7, "no two states share an icon");
  assert.deepEqual([1, 60, 1440, 0, 90].map(delayLabel), ["1 minuto", "1 hora", "1 día", "0 minutos", "90 minutos"]);
  assert.equal(edgeLabel(ticket09().spec, "bifurcacion", "espera"), "Caso 1");
  assert.equal(edgeLabel(ticket09().spec, "bifurcacion", "app-2"), "Si no");
  assert.equal(edgeLabel(ticket09().spec, "leer", "bifurcacion"), undefined);
});

test("a node named __proto__ gets its own position, through layout, a move, a rename, and a saved layout", () => {
  const at = (positions: Canvas["positions"], id: string) => positions.get(id);
  let canvas = renameNode(addNode(fresh(), "delay", "inicio").canvas, "espera", "__proto__");
  assert.deepEqual(at(canvas.positions, "__proto__"), at(layout(canvas.spec), "__proto__"));
  assert.ok(at(layout(canvas.spec), "__proto__"), "layout places the node");
  canvas = moveNode(canvas, "__proto__", { x: STEP, y: 0 });
  assert.equal(at(canvas.positions, "__proto__")?.x, (at(layout(canvas.spec), "__proto__")?.x ?? 0) + STEP);
  const saved = parseLayout(serializeLayout(canvas.positions));
  assert.deepEqual(at(placeNodes(canvas.spec, saved), "__proto__"), at(canvas.positions, "__proto__"));
  assert.equal(at(removeNode(canvas, "__proto__").positions, "__proto__"), undefined);
  // A saved layout that is not an object of points places nothing.
  assert.equal(parseLayout("[1]"), undefined);
  assert.deepEqual([...(parseLayout('{"a":{"x":1},"b":{"x":1,"y":2}}') ?? [])], [["b", { x: 1, y: 2 }]]);
});
