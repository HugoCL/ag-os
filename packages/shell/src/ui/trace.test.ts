import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { maxFormatChars } from "./format-value.ts";
import { loadUi } from "./load.testing.ts";
import type { ToolPart } from "./trace.tsx";

const { Reasoning, Sources, Tool } = await loadUi<typeof import("./trace.tsx")>("trace.tsx");

const html = (element: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(element);
const tool = (part: Partial<ToolPart> & Pick<ToolPart, "state">) =>
  html(
    createElement(Tool, {
      part: { type: "tool-readApprovedSources", toolCallId: "c1", input: { source: "norte" }, ...part } as ToolPart,
    }),
  );
const expanded = (markup: string) => markup.match(/aria-expanded="(true|false)"/)?.[1];

test("each tool state reads as a dot and a Spanish word, never colour alone", () => {
  const states = [
    ["input-streaming", "Preparando", "neutral"],
    ["input-available", "En curso", "primary"],
    ["output-available", "Completada", "success"],
    ["output-error", "Error", "destructive"],
    ["output-denied", "Denegada", "neutral"],
  ] as const;
  for (const [state, word, tone] of states) {
    const markup = tool({ state, output: "2 filas", errorText: "Falló" } as Partial<ToolPart> & {
      state: typeof state;
    });
    const status = markup.match(
      /<span class="ag-status ag-status-(\w+)[^"]*"><span class="ag-dot"><\/span>([^<]+)<\/span>/,
    );
    assert.ok(status, markup);
    assert.deepEqual([status[1], status[2]], [tone, word], state);
    assert.match(markup, /<span class="ag-disclosure-label">readApprovedSources<\/span>/);
  }
  assert.match(tool({ state: "input-available" }), /ag-status-live/, "a running call pulses");
  assert.doesNotMatch(tool({ state: "output-available", output: true }), /ag-status-live/);
});

test("a tool opens by default only when it failed, and the trigger says so with aria-expanded", () => {
  const failed = tool({ state: "output-error", errorText: "No se pudo generar la respuesta." });
  assert.equal(expanded(failed), "true");
  const controls = failed.match(/aria-controls="([^"]+)"/)?.[1];
  assert.ok(controls && failed.includes(`id="${controls}"`), "aria-controls names the open content");
  assert.match(failed, /<p class="ag-label">Error<\/p><pre class="ag-tool-pre ag-tool-error" tabindex="0">No se pudo/);

  const done = tool({ state: "output-available", output: true });
  assert.equal(expanded(done), "false");
  assert.doesNotMatch(done, /ag-disclosure-content|aria-controls/, "closed: no content, no dangling reference");

  const opened = html(
    createElement(Tool, {
      part: { type: "tool-x", toolCallId: "c", state: "output-available", input: {}, output: { filas: 2 } },
      defaultOpen: true,
    }),
  );
  assert.equal(expanded(opened), "true");
  assert.doesNotMatch(opened, /Parámetros/, "an empty input is not shown");
  assert.match(opened, /Resultado<\/p><pre[^>]*>\{\n {2}&quot;filas&quot;: 2\n\}<\/pre>/);

  const preparing = html(
    createElement(Tool, { part: { type: "tool-x", toolCallId: "c", state: "input-streaming" }, defaultOpen: true }),
  );
  assert.match(preparing, /<p class="ag-tool-note">Sin detalles todavía.<\/p>/, "an open line is never empty");
});

test("a tool shows its name, state, input, output and error text, and nothing else the part carries", () => {
  const markup = html(
    createElement(Tool, {
      defaultOpen: true,
      part: {
        type: "dynamic-tool",
        toolName: "lookup",
        toolCallId: "call-secret-id",
        title: "titulo-oculto",
        providerExecuted: true,
        toolMetadata: { token: "metadata-oculta" },
        state: "output-available",
        input: { consulta: "cajas" },
        output: "18 cajas",
        callProviderMetadata: { agos: { credential: "credencial-oculta" } },
        resultProviderMetadata: { agos: { raw: "carga-oculta" } },
      },
    }),
  );
  assert.match(markup, /lookup/);
  assert.match(markup, /&quot;consulta&quot;: &quot;cajas&quot;/);
  assert.match(markup, /18 cajas/);
  for (const hidden of ["call-secret-id", "titulo-oculto", "metadata-oculta", "credencial-oculta", "carga-oculta"]) {
    assert.ok(!markup.includes(hidden), `${hidden} stays out of the page`);
  }
});

test("a closed tool line never reads its detail, and an open one survives any value", () => {
  let reads = 0;
  const input = Object.defineProperty({}, "consulta", {
    enumerable: true,
    get() {
      reads++;
      return "cajas";
    },
  });
  const closed = tool({ state: "output-available", input, output: input });
  assert.equal(expanded(closed), "false");
  assert.equal(reads, 0, "nothing is read or formatted while the line is closed");

  const cycle: Record<string, unknown> = { total: 43n };
  cycle.self = cycle;
  let deep: unknown = cycle;
  for (let level = 0; level < 100_000; level++) deep = { a: deep };
  const open = html(
    createElement(Tool, {
      part: { type: "tool-x", toolCallId: "c", state: "output-available", input: cycle, output: deep },
      defaultOpen: true,
    }),
  );
  assert.match(open, /&quot;total&quot;: 43n/);
  assert.match(open, /\[circular\]/);
  assert.ok(open.length < 3 * maxFormatChars, `${open.length}`);
});

test("reasoning is open while it streams and folded once it ends", () => {
  const live = html(createElement(Reasoning, { isStreaming: true }, "Reviso las fuentes…"));
  assert.equal(expanded(live), "true");
  assert.match(live, /Pensando…/);
  assert.match(live, /<div class="ag-reasoning-text">Reviso las fuentes…<\/div>/);
  const done = html(createElement(Reasoning, null, "Reviso las fuentes…"));
  assert.equal(expanded(done), "false");
  assert.match(done, /Razonamiento/);
  assert.doesNotMatch(done, /Reviso/);
});

test("sources show approved labels as buttons to open, and a failed source as a sentence", () => {
  const north = { id: "a", label: "Inventario norte" };
  const sources = [north, { id: "b", label: "Inventario sur" }];
  const closed = html(createElement(Sources, { sources, onOpen: () => {} }));
  assert.equal(expanded(closed), "false");
  assert.match(closed, /2 fuentes/);
  const open = html(createElement(Sources, { sources, onOpen: () => {}, defaultOpen: true }));
  assert.equal(
    [...open.matchAll(/<button type="button" class="ag-source-open" aria-haspopup="dialog">([^<]+)<\/button>/g)]
      .map((match) => match[1])
      .join(", "),
    "Inventario norte, Inventario sur",
  );

  const failed = html(createElement(Sources, { sources: [north], failures: ["Proveedores: Fuente no disponible."] }));
  assert.equal(expanded(failed), "true", "a failure is never hidden behind a closed line");
  assert.match(failed, /1 fuente · 1 sin leer/);
  assert.match(failed, /<p class="ag-error"><svg[^>]*>.*<\/svg>Proveedores: Fuente no disponible.<\/p>/);
  assert.match(failed, /<span>Inventario norte<\/span>/, "without onOpen a label is plain text");

  assert.match(
    html(createElement(Sources, { sources: [], failures: ["Sur: Fuente no disponible."] })),
    /1 fuente sin leer/,
  );
  assert.equal(html(createElement(Sources, { sources: [], failures: [] })), "");
});
