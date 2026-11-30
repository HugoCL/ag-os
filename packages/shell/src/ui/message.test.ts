import assert from "node:assert/strict";
import test from "node:test";
import type { UIMessage } from "ai";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { loadUi } from "./load.testing.ts";

const { MessageParts } = await loadUi<typeof import("./message.tsx")>("message.tsx");

const reply = { type: "text", text: "Según **dos** listas." } as const;
const sources = { type: "data-sources", data: { references: [], failures: [] } } as const;
const tool = {
  type: "dynamic-tool",
  toolName: "displayUi",
  toolCallId: "t1",
  state: "input-available",
  input: {},
} as const;
const intro = { type: "text", text: "Primero." } as const;

const html = (parts: UIMessage["parts"]) =>
  renderToStaticMarkup(
    createElement(MessageParts, {
      message: { id: "m1", role: "assistant", parts },
      renderTool: () => createElement("aside", null, "herramienta"),
      renderData: () => createElement("aside", null, "fuentes"),
    }),
  );

test("a sourced turn reads the same live and after a reload: its text, then its sources", () => {
  const live = html([sources, reply]);
  assert.equal(live, html([reply, sources]), "live order (sources first) and stored order render alike");
  assert.ok(live.indexOf("Según") < live.indexOf("fuentes"), live);
});

test("text parts come first, then tool and data parts, each group in arrival order", () => {
  const markup = html([tool, intro, sources, reply]);
  const order = ["Primero.", "Según", "herramienta", "fuentes"].map((text) => markup.indexOf(text));
  assert.ok(
    order.every((at) => at >= 0),
    markup,
  );
  assert.deepEqual(
    order,
    [...order].sort((a, b) => a - b),
    markup,
  );
});
