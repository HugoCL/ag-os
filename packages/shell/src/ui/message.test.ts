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

const plain = (parts: UIMessage["parts"], renderTool?: () => null) =>
  renderToStaticMarkup(
    createElement(MessageParts, { message: { id: "m2", role: "assistant", parts }, ...(renderTool && { renderTool }) }),
  );

test("the trace: reasoning becomes Reasoning, a tool becomes Tool, displayUi stays for renderTool", () => {
  const thinking = { type: "reasoning", text: "Sumo las dos fuentes.", state: "done" } as const;
  const read = {
    type: "tool-readApprovedSources",
    toolCallId: "call_sources",
    state: "output-available",
    input: {},
    output: true,
  } as const;
  const surface = { ...tool, toolCallId: "t2", state: "output-available", output: {} } as const;
  const markup = plain([thinking, read, surface, reply], () => null);
  assert.match(markup, /class="ag-disclosure ag-reasoning".*Razonamiento/);
  assert.match(markup, /class="ag-disclosure ag-tool".*readApprovedSources.*Completada/);
  assert.equal(markup.match(/ag-disclosure /g)?.length, 2, "displayUi draws no Tool line");
  assert.ok(markup.indexOf("Según") < markup.indexOf("Razonamiento"), "the trace sits under the reply");
  assert.equal(
    plain([{ type: "reasoning", text: "", state: "done" }]),
    "",
    "an empty finished reasoning draws nothing",
  );
});

test("a reply with only text draws no trace", () => {
  assert.doesNotMatch(plain([intro, reply]), /ag-disclosure/);
});
