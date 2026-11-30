import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { type CodeRenderer, maxTableCells, parseBlocks, parseInline, renderMarkdown, safeHref } from "./markdown.ts";

// Mirrors CodeBlock: the language and the code reach the page only as text children.
const code: CodeRenderer = ({ key, code, language }) =>
  createElement(
    "figure",
    { key },
    createElement("figcaption", null, language),
    createElement("pre", null, createElement("code", null, code)),
  );

const html = (markdown: string) => renderToStaticMarkup(createElement("div", null, renderMarkdown(markdown, code)));

const allowed: Record<string, readonly string[]> = {
  div: ["class"],
  p: [],
  h3: [],
  h4: [],
  h5: [],
  h6: [],
  ul: [],
  ol: ["start"],
  li: [],
  blockquote: [],
  table: ["class"],
  thead: [],
  tbody: [],
  tr: [],
  th: ["scope"],
  td: [],
  code: ["class"],
  strong: [],
  em: [],
  a: ["href", "target", "rel"],
  figure: [],
  figcaption: [],
  pre: [],
};

/**
 * Every element and attribute in the markup. React escapes `<` in text and `"` in attribute values, so each `<`
 * left in the output opens a real element.
 */
function elements(markup: string) {
  return [...markup.matchAll(/<([a-zA-Z][\w-]*)([^>]*)>/gu)].map(([, tag = "", rest = ""]) => ({
    tag,
    attributes: Object.fromEntries(
      [...rest.matchAll(/\s([^\s=/]+)(?:="([^"]*)")?/gu)].map(([, name = "", value = ""]) => [name, value]),
    ),
  }));
}

const textOf = (markup: string) =>
  markup
    .replace(/<[^>]*>/gu, "")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#x27;", "'")
    .replaceAll("&amp;", "&");

function assertOnlyMarkdown(markdown: string) {
  const markup = html(markdown);
  for (const { tag, attributes } of elements(markup)) {
    assert.ok(tag in allowed, `<${tag}> came from ${JSON.stringify(markdown)}`);
    for (const [name, value] of Object.entries(attributes)) {
      assert.ok(allowed[tag]?.includes(name), `<${tag} ${name}> came from ${JSON.stringify(markdown)}`);
      if (name === "href") assert.match(value, /^https?:\/\/[^\s"'<>`]+$/u, `href ${value}`);
      if (name === "rel") assert.equal(value, "noopener noreferrer");
      if (name === "target") assert.equal(value, "_blank");
      if (name === "class") assert.match(value, /^ag-(table|table-scroll|inline-code)$/u);
      if (name === "start") assert.match(value, /^\d+$/u);
      if (name === "scope") assert.equal(value, "col");
    }
    if (tag === "a")
      assert.deepEqual(Object.keys(attributes).sort(), ["href", "rel", "target"], "every link is complete");
  }
  return markup;
}

const hostile = [
  "<script>alert(1)</script>",
  '<img src=x onerror="alert(1)">',
  "<iframe src=https://evil.example></iframe>",
  '<a href="javascript:alert(1)">pulsa</a>',
  "<svg onload=alert(1)><style>*{display:none}</style>",
  "<div onclick=alert(1)>texto</div>",
  "&lt;script&gt;alert(1)&lt;/script&gt;",
  "[pulsa](javascript:alert(1))",
  "[pulsa](JaVaScRiPt:alert(1))",
  "[pulsa]( javascript:alert(1))",
  "[pulsa](java\tscript:alert(1))",
  "[pulsa](data:text/html,<script>alert(1)</script>)",
  "[pulsa](vbscript:msgbox(1))",
  "[pulsa](//evil.example)",
  "[pulsa](file:///etc/passwd)",
  '[pulsa](https://ok.example" onmouseover="alert(1))',
  '[pulsa](https://ok.example/"onmouseover="alert(1))',
  "[pulsa](https://ok.example/<script>)",
  "[<img src=x onerror=alert(1)>](https://ok.example)",
  "**<b onclick=alert(1)>negrita</b>**",
  "*<i onmouseover=alert(1)>cursiva</i>*",
  "`<script>alert(1)</script>`",
  "# <h1 onclick=alert(1)>título</h1>",
  "> <blockquote onclick=alert(1)>cita</blockquote>",
  "- <li onclick=alert(1)>uno</li>\n- [x](javascript:alert(1))",
  "| <b>a</b> | b |\n|---|---|\n| <img src=x onerror=alert(1)> | [x](javascript:alert(1)) |",
  '```"><script>alert(1)</script>\n<script>alert(2)</script>\n```',
  "```js\nconst a = '<script>alert(1)</script>';",
  "**negrita *cursiva [enlace](https://ok.example/a) cursiva* negrita**",
  "[**negrita** y `código`](https://ok.example)",
  "**sin cerrar *tampoco `ni esto [ni](https://ok.example",
  "***<script>***",
  "[[[[x](javascript:alert(1))]]]]",
];

test("hostile model text never becomes an element or an attribute, and stays readable as text", () => {
  for (const markdown of hostile) {
    const markup = assertOnlyMarkdown(markdown);
    for (const fragment of ["<script>", "<img", "onerror", "onclick", "javascript:", "data:text"]) {
      if (markdown.includes(fragment)) {
        assert.ok(textOf(markup).includes(fragment), `${fragment} kept as text in ${JSON.stringify(markdown)}`);
      }
    }
  }
});

test("a link is only http or https, opens apart, and carries noopener noreferrer", () => {
  const links = elements(html("[uno](https://ok.example/a?b=1) y [dos](http://ok.example) y [tres](ftp://x.example)"))
    .filter(({ tag }) => tag === "a")
    .map(({ attributes }) => attributes);
  assert.deepEqual(links, [
    { href: "https://ok.example/a?b=1", target: "_blank", rel: "noopener noreferrer" },
    { href: "http://ok.example/", target: "_blank", rel: "noopener noreferrer" },
  ]);
  assert.equal(safeHref("javascript:alert(1)"), undefined);
  assert.equal(safeHref("https://"), undefined);
  assert.equal(safeHref(`https://ok.example/${"a".repeat(2048)}`), undefined);
});

test("renders paragraphs, headings, lists, quotes, tables, fenced code, inline code, bold and italic", () => {
  assert.deepEqual(parseBlocks("# Uno\n\n### Tres ###\n\nUna línea\ny otra\n\n> cita\n> sigue"), [
    { kind: "heading", level: 1, text: "Uno" },
    { kind: "heading", level: 3, text: "Tres" },
    { kind: "paragraph", text: "Una línea\ny otra" },
    { kind: "quote", text: "cita sigue" },
  ]);
  assert.deepEqual(parseBlocks("3. tres\n4. cuatro\n- a\n- b"), [
    { kind: "list", ordered: true, start: 3, items: ["tres", "cuatro"] },
    { kind: "list", ordered: false, start: 1, items: ["a", "b"] },
  ]);
  assert.deepEqual(parseBlocks("| Tarea | Día |\n|:--|--:|\n| Cajas | Lunes | de más |\n| Banco |"), [
    {
      kind: "table",
      head: ["Tarea", "Día"],
      rows: [
        ["Cajas", "Lunes"],
        ["Banco", ""],
      ],
    },
  ]);
  assert.deepEqual(parseBlocks("```ts\nconst a = 1;\n```\ntexto"), [
    { kind: "code", language: "ts", code: "const a = 1;" },
    { kind: "paragraph", text: "texto" },
  ]);
  assert.deepEqual(parseInline("a `b` **c *d* e** *f* [g](https://ok.example)"), [
    { kind: "text", text: "a " },
    { kind: "code", text: "b" },
    { kind: "text", text: " " },
    {
      kind: "strong",
      children: [
        { kind: "text", text: "c " },
        { kind: "em", children: [{ kind: "text", text: "d" }] },
        { kind: "text", text: " e" },
      ],
    },
    { kind: "text", text: " " },
    { kind: "em", children: [{ kind: "text", text: "f" }] },
    { kind: "text", text: " " },
    { kind: "link", href: "https://ok.example/", children: [{ kind: "text", text: "g" }] },
  ]);
  assert.equal(
    html("## Plan\n\n1. Uno\n2. Dos"),
    "<div><h4>Plan</h4><ol><li>Uno</li><li>Dos</li></ol></div>",
    "a model's ## sits below the page's own headings",
  );
});

test("an unclosed fence mid-stream renders as code, and unclosed inline Markdown stays literal", () => {
  assert.deepEqual(parseBlocks("Mira:\n```ts\nconst a = 1;\nconst b"), [
    { kind: "paragraph", text: "Mira:" },
    { kind: "code", language: "ts", code: "const a = 1;\nconst b" },
  ]);
  assert.deepEqual(parseInline("**sin cerrar *tampoco `ni esto"), [
    { kind: "text", text: "**sin cerrar *tampoco `ni esto" },
  ]);
  assert.deepEqual(parseBlocks("| a | b |"), [{ kind: "paragraph", text: "| a | b |" }], "a table needs its rule");
});

test("a fence closes only on a run of its own marker, as long or longer, alone on its line", () => {
  const body = ["```ts", "```", "````` y más", "~~~~", "    ````", "``"];
  assert.deepEqual(parseBlocks(["````md", ...body, "````  ", "después"].join("\n")), [
    { kind: "code", language: "md", code: body.join("\n") },
    { kind: "paragraph", text: "después" },
  ]);
  assert.deepEqual(parseBlocks("~~~\n```\n   ~~~~\nfuera\n```\nb\n`````"), [
    { kind: "code", language: "", code: "```" },
    { kind: "paragraph", text: "fuera" },
    { kind: "code", language: "", code: "b" },
  ]);
  assert.deepEqual(parseBlocks("```\n```js sigue abierto"), [
    { kind: "code", language: "", code: "```js sigue abierto" },
  ]);
});

test("an image stays literal text, its alt and URL included, and never becomes a link", () => {
  for (const markdown of [
    "![plano](https://ok.example/plano.png)",
    "![**negrita**](https://ok.example/a.png)",
    "![x](javascript:alert(1))",
    "[![x](https://a.example/i.png)](https://b.example)",
  ]) {
    assert.deepEqual(parseInline(markdown), [{ kind: "text", text: markdown }], markdown);
  }
  assert.deepEqual(parseInline("! [a](https://ok.example) y ![b"), [
    { kind: "text", text: "! " },
    { kind: "link", href: "https://ok.example/", children: [{ kind: "text", text: "a" }] },
    { kind: "text", text: " y ![b" },
  ]);
});

test("a table needs a rule as wide as its header and renders at most maxTableCells cells", () => {
  assert.deepEqual(parseBlocks("| a | b |\n|---|\n| 1 | 2 |"), [
    { kind: "paragraph", text: "| a | b |\n|---|\n| 1 | 2 |" },
  ]);
  assert.deepEqual(parseBlocks("| a |\n|---|---|\n| 1 |"), [{ kind: "paragraph", text: "| a |\n|---|---|\n| 1 |" }]);

  const table = (columns: number, rows: number) =>
    [`|${" h |".repeat(columns)}`, `|${"-|".repeat(columns)}`, ...Array.from({ length: rows }, () => "|x|")].join("\n");
  const columns = 40;
  const fits = maxTableCells / columns - 1;
  assert.equal(parseBlocks(table(columns, fits))[0]?.kind, "table", "a table at the budget renders");
  assert.deepEqual(parseBlocks(table(columns, fits + 1)), [{ kind: "paragraph", text: table(columns, fits + 1) }]);

  const cellsIn = (markup: string) => markup.match(/<t[hd][\s>]/gu)?.length ?? 0;
  assert.equal(cellsIn(html(table(columns, fits))), maxTableCells);
  for (const markdown of [table(1000, 1000), table(maxTableCells, 0)]) {
    const markup = html(markdown);
    assert.ok(cellsIn(markup) <= maxTableCells, `${cellsIn(markup)} cells from ${markdown.length} characters`);
  }
  assert.ok(parseBlocks("|-|\n".repeat(5000)).length <= 2, "an over-budget table is one block, not one per line");
});

test("long runs of unmatched delimiters parse in linear time", () => {
  const size = 200_000;
  for (const markdown of [
    "[".repeat(size),
    "[a](".repeat(size / 4),
    "![".repeat(size / 2),
    "![a](".repeat(size / 5),
    "**".repeat(size / 2),
    "*a".repeat(size / 2),
    "` ``".repeat(size / 4),
    Array.from({ length: 600 }, (_, i) => `${"`".repeat(600 - i)} `).join(""),
    `# ${" #".repeat(size / 2)}x`,
    `|${" ".repeat(size)}x`,
    `|-|${" ".repeat(size)}`,
  ]) {
    const started = performance.now();
    html(markdown);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 1500, `${JSON.stringify(markdown.slice(0, 12))}… took ${Math.round(elapsed)} ms`);
  }
});
