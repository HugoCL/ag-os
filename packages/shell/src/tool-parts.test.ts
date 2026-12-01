import assert from "node:assert/strict";
import test from "node:test";
import type { UIMessage } from "ai";
import { cloneElement, createElement, isValidElement, type ReactElement } from "react";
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

const { Tool } = await loadUi<typeof import("./ui/trace.tsx")>("trace.tsx");
type Part = import("./ui/trace.tsx").ToolPart;

/** The line the Shell draws for a part, opened, as a person who clicks it would see it. */
const opened = (part: Part) => {
  const line = renderTool(part) ?? createElement(Tool, { part });
  assert.ok(isValidElement(line));
  return renderToStaticMarkup(cloneElement(line as ReactElement<{ defaultOpen?: boolean }>, { defaultOpen: true }));
};
const spec = { version: 1, kind: "checklist", title: "Mudanza", items: ["Cajas", "Llaves"] };
const excerpt = "Caja 2: libros. Inventario norte: 18 cajas";

test("a completed proposeApp reads as the draft it made and shows its title and items, validated against the app spec", () => {
  const markup = opened({
    type: "tool-proposeApp",
    toolCallId: "p",
    state: "output-available",
    input: spec,
    output: {},
  });
  assert.match(markup, /<span class="ag-disclosure-label">Borrador de app<\/span>/);
  assert.match(markup, /<p class="ag-label">Título<\/p><pre[^>]*>Mudanza<\/pre>/);
  assert.match(markup, /<p class="ag-label">Elementos<\/p><pre[^>]*>Cajas\nLlaves<\/pre>/);
});

test("an excerpt the model repeats into a partial, invalid, failed or unknown call never reaches the page", () => {
  const bad = { ...spec, title: excerpt };
  const parts: Part[] = [
    { type: "tool-proposeApp", toolCallId: "p1", state: "input-streaming", input: { title: excerpt } },
    { type: "tool-proposeApp", toolCallId: "p2", state: "input-available", input: bad },
    {
      type: "tool-proposeApp",
      toolCallId: "p3",
      state: "output-available",
      input: { ...spec, nota: excerpt },
      output: {},
    },
    {
      type: "tool-proposeApp",
      toolCallId: "p4",
      state: "output-available",
      input: { ...spec, items: Array.from({ length: 21 }, () => excerpt) },
      output: {},
    },
    { type: "tool-proposeApp", toolCallId: "p5", state: "output-error", input: bad, errorText: excerpt },
    {
      type: "tool-readApprovedSources",
      toolCallId: "r",
      state: "output-available",
      input: { excerpt },
      output: excerpt,
    },
    {
      type: "dynamic-tool",
      toolName: "proposeApp",
      toolCallId: "d1",
      state: "output-available",
      input: bad,
      output: {},
    },
    {
      type: "dynamic-tool",
      toolName: "lookup",
      toolCallId: "d2",
      state: "output-available",
      input: excerpt,
      output: excerpt,
    },
  ];
  for (const part of parts) {
    const markup = opened(part);
    assert.match(markup, /aria-expanded="true"/, part.toolCallId);
    assert.ok(!markup.includes("18 cajas"), `${part.toolCallId}: ${markup}`);
  }
  const failed = html([parts[4] as UIMessage["parts"][number]]);
  assert.match(
    failed,
    /aria-expanded="true".*La herramienta no pudo terminar\./,
    "a failed call opens on a fixed sentence",
  );
  assert.ok(!failed.includes("18 cajas"));
});
