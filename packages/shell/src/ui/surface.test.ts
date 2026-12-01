import assert from "node:assert/strict";
import test from "node:test";
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { uiSurfaceSchema } from "../../../agent/src/ui-surface.ts";
import { loadUi } from "./load.testing.ts";
import type { ModelSurface, UiSurfaceProps } from "./surface.tsx";

const { appChecklistLimit, parseModelSurface, UiSurface } = await loadUi<typeof import("./surface.tsx")>("surface.tsx");
const { UiSurfacePart } = await loadUi<typeof import("../ui-surface-part.tsx")>("../ui-surface-part.tsx");

const html = (props: UiSurfaceProps) => renderToStaticMarkup(createElement(UiSurface, props));
const refusal = '<p class="ag-muted" role="status">No se pudo mostrar la vista generada.</p>';
const model = (value: unknown) => {
  const surface = parseModelSurface(value);
  assert.ok(surface, JSON.stringify(value));
  return surface;
};
const planPayload = {
  version: 1,
  blocks: [
    { kind: "summary", title: "Plan de mudanza", text: "Empieza por lo que\nrequiere una reserva." },
    { kind: "checklist", title: "Antes de la mudanza", items: ["Reserva el transporte", "Consigue cajas"] },
  ],
} as const;
const plan = model(planPayload);

test("a summary is a titled paragraph and a read-only checklist is a list with no control", () => {
  const markup = html({ surface: plan });
  assert.equal(
    markup,
    '<div class="ag-surface">' +
      '<section class="ag-block ag-block-summary"><h3 class="ag-block-title">Plan de mudanza</h3>' +
      '<p class="ag-block-text">Empieza por lo que\nrequiere una reserva.</p></section>' +
      '<section class="ag-block ag-block-checklist"><h3 class="ag-block-title">Antes de la mudanza</h3>' +
      '<ul class="ag-checklist"><li>Reserva el transporte</li><li>Consigue cajas</li></ul></section>' +
      "</div>",
  );
});

test("an unknown kind or a missing surface refuses the whole view with one sentence", () => {
  const unknown = { version: 1, blocks: [plan.blocks[0], { kind: "iframe", title: "Contenido no admitido" }] };
  assert.equal(html({ surface: unknown as unknown as ModelSurface }), refusal);
  assert.equal(html({ surface: undefined }), refusal);
  assert.equal(html({ surface: { version: 1, blocks: null } as unknown as ModelSurface }), refusal);
});

const part = (output: unknown, state: "output-available" | "output-error" = "output-available") =>
  renderToStaticMarkup(
    createElement(UiSurfacePart, {
      part: { type: "tool-displayUi", toolCallId: "u", input: {}, state, output, errorText: "x" } as never,
    }),
  );

test("a displayUi payload outside catalog version 1 is refused, and a valid one draws with its preview", () => {
  for (const refused of [
    { version: 1, blocks: [{ kind: "iframe", title: "Contenido no admitido" }] },
    { version: 2, blocks: planPayload.blocks },
    { version: 1, blocks: [{ ...planPayload.blocks[1], items: Array.from({ length: 9 }, (_, n) => `Tarea ${n}`) }] },
    { version: 1, blocks: [{ ...planPayload.blocks[0], text: "x".repeat(481) }] },
    { version: 1, blocks: Array.from({ length: 5 }, () => planPayload.blocks[0]) },
    { version: 1, blocks: [{ ...planPayload.blocks[0], style: "color:red" }] },
  ]) {
    assert.equal(uiSurfaceSchema.safeParse(refused).success, false, JSON.stringify(refused));
    assert.equal(parseModelSurface(refused), undefined, JSON.stringify(refused));
    assert.equal(part(refused), refusal, JSON.stringify(refused));
  }
  assert.equal(part(planPayload, "output-error"), refusal, "a failed call is refused too");

  const markup = part(planPayload);
  assert.ok(markup.startsWith(`<div class="ag-generated">${html({ surface: plan })}<button`), markup);
  assert.match(markup, />Vista previa de app<\/button>/);
  assert.match(markup, /<dialog class="ag-dialog ag-dialog-md"[^>]*>.*Solo lectura\. No se ha creado ninguna app\./s);
  assert.equal(markup.split(html({ surface: plan })).length, 3, "the preview draws the same surface");
});

const hostile = [
  "<script>alert(1)</script>",
  '<img src=x onerror="alert(1)">',
  '"><svg onload=alert(1)>',
  '<a href="javascript:alert(1)">pulsa</a>',
  "**negrita** [enlace](https://evil.example)",
  "&lt;b&gt;ya escapado&lt;/b&gt;",
];

const allowed: Record<string, Set<string>> = {
  div: new Set(["class"]),
  section: new Set(["class"]),
  h3: new Set(["class"]),
  p: new Set(["class"]),
  ul: new Set(["class"]),
  li: new Set([]),
  label: new Set(["class"]),
  input: new Set(["type", "class", "checked"]),
  span: new Set(["class"]),
};

const decode = (markup: string) =>
  markup
    .replace(/<[^>]*>/g, "")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#x27;", "'")
    .replaceAll("&amp;", "&");

test("model text reaches the page as text only, in every block and in a live row", () => {
  for (const text of hostile) {
    const surface = model({
      version: 1,
      blocks: [
        { kind: "summary", title: text, text },
        { kind: "checklist", title: text, items: [text] },
      ],
    });
    const checklist = { title: text, items: [{ text, done: true }] };
    for (const [props, copies] of [
      [{ surface }, 4],
      [{ checklist }, 2],
      [{ checklist, onToggle() {} }, 2],
    ] as const) {
      const markup = html(props);
      for (const [, tag = "", rest = ""] of markup.matchAll(/<([a-zA-Z][\w-]*)([^>]*)>/g)) {
        const names = [...rest.matchAll(/\s([^\s=/]+)(?:="[^"]*")?/g)].map(([, name]) => name);
        assert.ok(allowed[tag], `<${tag}> from ${JSON.stringify(text)}`);
        for (const name of names)
          assert.ok(allowed[tag].has(name ?? ""), `${tag}[${name}] from ${JSON.stringify(text)}`);
      }
      assert.equal(decode(markup).split(text).length - 1, copies, JSON.stringify(text));
    }
  }
});

/** Calls each function component in the tree, so a test can reach the real `<input>` and its handler. */
function expand(node: ReactNode): ReactElement[] {
  if (Array.isArray(node)) return node.flatMap(expand);
  if (!node || typeof node !== "object" || !("type" in node)) return [];
  const element = node as ReactElement<{ children?: ReactNode }>;
  if (typeof element.type === "function") {
    return expand((element.type as (props: unknown) => ReactNode)(element.props));
  }
  return [element, ...expand(element.props.children)];
}

const inputs = (props: UiSurfaceProps) =>
  expand(createElement(UiSurface, props)).filter(
    (
      element,
    ): element is ReactElement<{
      checked: boolean;
      "aria-disabled"?: boolean;
      onChange: (event: { target: { checked: boolean } }) => void;
    }> => element.type === "input",
  );

test("a running app's rows are checkboxes that show app state and hand each toggle to the app", () => {
  const checklist = {
    title: "Tareas",
    items: [
      { text: "Cajas", done: true },
      { text: "Llaves", done: false },
      { text: "Cajas", done: false },
    ],
  };
  const toggles: [number, boolean][] = [];
  const live = { checklist, onToggle: (index: number, next: boolean) => void toggles.push([index, next]) };

  const markup = html(live);
  assert.match(markup, /<ul class="ag-checklist ag-checklist-live">/);
  const rows = [
    ...markup.matchAll(
      /<li><label class="ag-choice"><input type="checkbox" class="ag-check"( checked="")?\/><span( class="ag-done")?>(\w+)<\/span><\/label><\/li>/g,
    ),
  ];
  assert.deepEqual(
    rows.map(([, checked, done, text]) => [text, !!checked, !!done]),
    [
      ["Cajas", true, true],
      ["Llaves", false, false],
      ["Cajas", false, false],
    ],
    "a checked row is struck through, so the state is not the box alone",
  );

  const boxes = inputs(live);
  assert.deepEqual(
    boxes.map(({ props }) => props.checked),
    [true, false, false],
  );
  boxes[2]?.props.onChange({ target: { checked: true } });
  boxes[0]?.props.onChange({ target: { checked: false } });
  assert.deepEqual(toggles, [
    [2, true],
    [0, false],
  ]);

  const saving = inputs({ ...live, disabled: true });
  assert.deepEqual(
    saving.map(({ props }) => props["aria-disabled"]),
    [true, true, true],
    "aria-disabled, not disabled, so focus stays on the row",
  );
  saving[1]?.props.onChange({ target: { checked: true } });
  assert.equal(toggles.length, 2, "a toggle while saving is ignored");

  assert.deepEqual(inputs({ checklist }), [], "a draft's rows, with no onToggle, have no control");
  assert.match(html({ checklist }), /<ul class="ag-checklist"><li>Cajas<\/li><li>Llaves<\/li><li>Cajas<\/li><\/ul>/);
});

test("an app checklist draws up to its limit and refuses a longer one", () => {
  const rows = (length: number) => Array.from({ length }, (_, n) => ({ text: `Tarea ${n}`, done: false }));
  const full = html({ checklist: { title: "Tareas", items: rows(appChecklistLimit) }, onToggle() {} });
  assert.equal(full.split("<li>").length - 1, 100);
  assert.equal(html({ checklist: { title: "Tareas", items: rows(appChecklistLimit + 1) }, onToggle() {} }), refusal);
});
