import assert from "node:assert/strict";
import test from "node:test";
import type { UIMessage } from "ai";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { loadUi } from "./ui/load.testing.ts";

const { renderTool } = await loadUi<typeof import("./tool-parts.tsx")>("../tool-parts.tsx");
const { MessageParts } = await loadUi<typeof import("./ui/message.tsx")>("message.tsx");

const html = (parts: UIMessage["parts"]) =>
  renderToStaticMarkup(createElement(MessageParts, { message: { id: "m", role: "assistant", parts }, renderTool }));
const lines = (markup: string) => markup.match(/class="ag-disclosure ag-tool"/g)?.length ?? 0;
const surface = { version: 1, blocks: [{ kind: "summary", title: "Mudanza", text: "Tres semanas." }] };

test("the Shell draws displayUi as its generated view, never as a Tool line", () => {
  const done = html([
    { type: "tool-displayUi", toolCallId: "u1", state: "output-available", input: {}, output: surface },
  ]);
  assert.match(done, /Mudanza/);
  assert.match(done, /Vista previa de app/);
  assert.equal(lines(done), 0, done);

  const running = html([{ type: "tool-displayUi", toolCallId: "u2", state: "input-available", input: {} }]);
  assert.equal(running, "", "a view that is not ready draws nothing");

  const dynamic = html([
    {
      type: "dynamic-tool",
      toolName: "displayUi",
      toolCallId: "u3",
      state: "output-available",
      input: {},
      output: surface,
    },
  ]);
  assert.equal(dynamic, "", "a dynamic displayUi is not drawn at all");
});

test("the Shell keeps the default Tool line for every other tool", () => {
  const markup = html([
    { type: "tool-readApprovedSources", toolCallId: "r1", state: "output-available", input: {}, output: true },
    { type: "dynamic-tool", toolName: "lookup", toolCallId: "d1", state: "input-streaming", input: undefined },
  ]);
  assert.equal(lines(markup), 2, markup);
  assert.match(markup, /readApprovedSources.*Completada.*lookup.*Preparando/);
});
