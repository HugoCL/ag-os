import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { addNode, emptySpec, layout, renameNode } from "./flow-model.ts";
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
