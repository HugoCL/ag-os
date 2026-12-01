import assert from "node:assert/strict";
import test from "node:test";
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { uiSurfaceSchema } from "../../../agent/src/ui-surface.ts";
import { loadUi } from "./load.testing.ts";
import type { UiSurfaceProps } from "./surface.tsx";

const { UiSurface } = await loadUi<typeof import("./surface.tsx")>("surface.tsx");
const { UiSurfacePart } = await loadUi<typeof import("../ui-surface-part.tsx")>("../ui-surface-part.tsx");

const html = (props: UiSurfaceProps) => renderToStaticMarkup(createElement(UiSurface, props));
const refusal = '<p class="ag-muted" role="status">No se pudo mostrar la vista generada.</p>';
const plan = {
  version: 1,
  blocks: [
    { kind: "summary", title: "Plan de mudanza", text: "Empieza por lo que\nrequiere una reserva." },
    { kind: "checklist", title: "Antes de la mudanza", items: ["Reserva el transporte", "Consigue cajas"] },
  ],
} as const;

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
  assert.equal(html({ surface: unknown as unknown as UiSurfaceProps["surface"] }), refusal);
  assert.equal(html({ surface: undefined }), refusal);
  assert.equal(html({ surface: { version: 1, blocks: null } as unknown as UiSurfaceProps["surface"] }), refusal);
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
    { version: 2, blocks: plan.blocks },
    { version: 1, blocks: [{ ...plan.blocks[1], items: Array.from({ length: 9 }, (_, n) => `Tarea ${n}`) }] },
    { version: 1, blocks: [{ ...plan.blocks[0], text: "x".repeat(481) }] },
    { version: 1, blocks: Array.from({ length: 5 }, () => plan.blocks[0]) },
    { version: 1, blocks: [{ ...plan.blocks[0], style: "color:red" }] },
  ]) {
    assert.equal(uiSurfaceSchema.safeParse(refused).success, false, JSON.stringify(refused));
    assert.equal(part(refused), refusal, JSON.stringify(refused));
  }
  assert.equal(part(plan, "output-error"), refusal, "a failed call is refused too");

  const markup = part(plan);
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
    const surface = {
      version: 1,
      blocks: [
        { kind: "summary", title: text, text },
        { kind: "checklist", title: text, items: [text] },
      ],
    } as const;
    for (const checklist of [undefined, { checked: [true], onToggle() {} }]) {
      const markup = html({ surface, checklist });
      for (const [, tag = "", rest = ""] of markup.matchAll(/<([a-zA-Z][\w-]*)([^>]*)>/g)) {
        const names = [...rest.matchAll(/\s([^\s=/]+)(?:="[^"]*")?/g)].map(([, name]) => name);
        assert.ok(allowed[tag], `<${tag}> from ${JSON.stringify(text)}`);
        for (const name of names)
          assert.ok(allowed[tag].has(name ?? ""), `${tag}[${name}] from ${JSON.stringify(text)}`);
      }
      assert.equal(decode(markup).split(text).length - 1, 4, JSON.stringify(text));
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
  const surface = {
    version: 1,
    blocks: [{ kind: "checklist", title: "Tareas", items: ["Cajas", "Llaves", "Cajas"] }],
  } as const;
  const toggles: [number, boolean][] = [];
  const live = {
    checked: [true, false, false],
    onToggle: (index: number, next: boolean) => toggles.push([index, next]),
  };

  const markup = html({ surface, checklist: live });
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

  const boxes = inputs({ surface, checklist: live });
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

  const saving = inputs({ surface, checklist: { ...live, disabled: true } });
  assert.deepEqual(
    saving.map(({ props }) => props["aria-disabled"]),
    [true, true, true],
    "aria-disabled, not disabled, so focus stays on the row",
  );
  saving[1]?.props.onChange({ target: { checked: true } });
  assert.equal(toggles.length, 2, "a toggle while saving is ignored");

  assert.deepEqual(inputs({ surface }), [], "without app state the same rows have no control");
});
