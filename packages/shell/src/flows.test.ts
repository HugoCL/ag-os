import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { addNode, emptySpec, layout, renameNode, setDraft } from "./flow-model.ts";
import { loadUi } from "./ui/load.testing.ts";

const { FlowCanvas } = await loadUi<typeof import("./flows.tsx")>("../flows.tsx");

test("the canvas draws a step named __proto__ without an error it does not have", () => {
  const spec = emptySpec();
  const canvas = renameNode(
    addNode({ spec, positions: layout(spec) }, "delay", "inicio").canvas,
    "espera",
    "__proto__",
  );
  const draw = (errors: Map<string, string>) =>
    renderToStaticMarkup(createElement(FlowCanvas, { canvas, apps: [], errors, onChange: () => {} }));
  const markup = draw(new Map());
  assert.match(markup, /aria-label="Espera: __proto__/);
  assert.doesNotMatch(markup, /data-invalid/);
  // Control: an error the step has is drawn on it.
  assert.match(draw(new Map([["__proto__", "La espera debe durar de 1 minuto a 30 días."]])), /data-invalid/);
});

test("the canvas flags a step whose field holds an invalid draft", () => {
  const spec = emptySpec();
  const canvas = addNode({ spec, positions: layout(spec) }, "delay", "inicio").canvas;
  const draw = (next: typeof canvas) =>
    renderToStaticMarkup(createElement(FlowCanvas, { canvas: next, apps: [], errors: new Map(), onChange: () => {} }));
  const flagged = draw(setDraft(canvas, "espera", "minutes", { text: "", error: "Escribe un número entero." }));
  assert.match(flagged, /data-invalid/);
  assert.match(flagged, /Corrige o descarta el valor no válido de este paso\./);
  // Control: the same canvas without the draft flags nothing.
  assert.doesNotMatch(draw(canvas), /data-invalid/);
});

test("a locked canvas takes no edits while a proposal's request is in flight", () => {
  const spec = emptySpec();
  const canvas = addNode({ spec, positions: layout(spec) }, "delay", "inicio").canvas;
  const draw = (locked: boolean) =>
    renderToStaticMarkup(
      createElement(FlowCanvas, { canvas, apps: [], errors: new Map(), onChange: () => {}, locked }),
    );
  const locked = draw(true);
  assert.match(locked, /class="flow-canvas-view"[^>]*inert=""/);
  assert.match(locked, /aria-busy="true"/);
  // Control: an unlocked canvas takes edits.
  assert.doesNotMatch(draw(false), /inert|aria-busy/);
});
