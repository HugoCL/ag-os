import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { loadUi } from "./ui/load.testing.ts";

const { SourceCitations } = await loadUi<typeof import("./source-parts.tsx")>("../source-parts.tsx");

test("a reply's citations count every source that failed, even when their sentences match", () => {
  const markup = renderToStaticMarkup(
    createElement(SourceCitations, {
      references: [{ id: "n", label: "Inventario norte" }],
      failures: ["Fuente no disponible.", "Fuente no disponible."],
      chatId: "c",
      onDraft: () => {},
    }),
  );
  assert.match(markup, /1 fuente · 2 sin leer/);
  assert.equal(markup.match(/Fuente no disponible\./g)?.length, 1, markup);
});
