import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { loadUi } from "./load.testing.ts";
import { type ListItem, maxListDepth, maxTableCells, parseBlocks, parseInline, safeHref } from "./markdown.ts";

const items = (...texts: string[]): ListItem[] => texts.map((text) => ({ text, lists: [] }));

const { Response } = await loadUi<typeof import("./response.tsx")>("response.tsx");

const html = (markdown: string) => renderToStaticMarkup(createElement(Response, null, markdown));

const geometry = /^[\d .,a-zA-Z-]+$/u;

/** Every element `Response` may write, and the values each attribute may take. */
const allowed: Record<string, Record<string, RegExp>> = {
  div: { class: /^ag-(response|table-scroll)$/u },
  p: {},
  h3: {},
  h4: {},
  h5: {},
  h6: {},
  ul: {},
  ol: { start: /^\d+$/u },
  li: {},
  blockquote: {},
  table: { class: /^ag-table$/u },
  thead: {},
  tbody: {},
  tr: {},
  th: { scope: /^col$/u },
  td: {},
  code: { class: /^ag-inline-code$/u },
  strong: {},
  em: {},
  a: { href: /^https?:\/\/[^\s"'<>`]+$/u, target: /^_blank$/u, rel: /^noopener noreferrer$/u },
  figure: { class: /^ag-code$/u },
  figcaption: { class: /^ag-code-bar$/u },
  span: { class: /^ag-code-name$/u },
  button: { type: /^button$/u, class: /^ag-btn ag-btn-ghost ag-btn-sm$/u },
  svg: {
    class: /^ag-icon$/u,
    width: /^16$/u,
    height: /^16$/u,
    viewBox: /^0 0 24 24$/u,
    fill: /^none$/u,
    stroke: /^currentColor$/u,
    "stroke-width": /^1\.75$/u,
    "stroke-linecap": /^round$/u,
    "stroke-linejoin": /^round$/u,
    "aria-hidden": /^true$/u,
  },
  rect: { width: geometry, height: geometry, x: geometry, y: geometry, rx: geometry, ry: geometry },
  path: { d: geometry },
  pre: { tabindex: /^0$/u },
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
      const pattern = allowed[tag]?.[name];
      assert.ok(pattern, `<${tag} ${name}> came from ${JSON.stringify(markdown)}`);
      assert.match(value, pattern, `<${tag} ${name}="${value}"> came from ${JSON.stringify(markdown)}`);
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

test("a code block's label and body reach the page as text, never as markup or an attribute", () => {
  const label = '"onmouseover="alert(1)<script>';
  const body = '<script>alert(2)</script>\n<img src=x onerror="alert(3)">';
  const markup = assertOnlyMarkdown(`\`\`\`${label}\n${body}\n\`\`\``);
  const name = /<span class="ag-code-name">([^<]*)<\/span>/u.exec(markup)?.[1];
  const code = /<pre tabindex="0"><code>([^<]*)<\/code><\/pre>/u.exec(markup)?.[1];
  assert.equal(name && textOf(name), label, "the fence label is the code block's name, as text");
  assert.equal(code && textOf(code), body, "the code body is one text node");
  for (const { attributes } of elements(markup)) {
    for (const value of Object.values(attributes)) assert.doesNotMatch(value, /alert|script|onerror/u);
  }
});

const escaped = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;");

test("unsafe schemes and Markdown the Shell does not support come out exactly as written", () => {
  for (const markdown of [
    "[pulsa](javascript&#58;alert(1))",
    "[pulsa](&#106;avascript:alert(1))",
    "[pulsa](javascript&colon;alert(1))",
    "[pulsa](&#x6A;&#x61;vascript:alert(1))",
    "[pulsa](javascript%3Aalert(1))",
    "[pulsa](%6Aavascript:alert(1))",
    "[pulsa](https%3A%2F%2Fok.example)",
    "[pulsa](//evil.example)",
    "[pulsa](//evil.example/ruta?a=1)",
    "[pulsa](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)",
    "[pulsa](DATA:text/html,<b>hola</b>)",
    "[pulsa](vbscript:msgbox)",
    "[pulsa](VBScript:msgbox(1))",
    "[pulsa][ref]",
    "[pulsa][]",
    "[ref]: https://ok.example",
    "<https://ok.example>",
    "<mailto:a@b.example>",
    "https://ok.example",
    "![plano](https://ok.example/plano.png)",
    "![x](javascript:alert(1))",
    "[![x](https://a.example/i.png)](https://b.example)",
  ]) {
    assert.equal(html(markdown), `<div class="ag-response"><p>${escaped(markdown)}</p></div>`, markdown);
  }
});

test("a link's URL keeps balanced parentheses and ends at the one that closes the link", () => {
  const link = (markdown: string) => parseInline(markdown).flatMap((node) => (node.kind === "link" ? [node.href] : []));
  assert.deepEqual(link("[Mercurio](https://es.wikipedia.org/wiki/Mercurio_(planeta))"), [
    "https://es.wikipedia.org/wiki/Mercurio_(planeta)",
  ]);
  assert.deepEqual(link("[a](https://x.example/a((b))c) y [b](https://x.example/b)"), [
    "https://x.example/a((b))c",
    "https://x.example/b",
  ]);
  assert.deepEqual(parseInline("[a](https://x.example/a)b)"), [
    { kind: "link", href: "https://x.example/a", children: [{ kind: "text", text: "a" }] },
    { kind: "text", text: "b)" },
  ]);
  for (const open of ["[a](https://x.example/(b)", "[a](https://x.example/(b c))"]) {
    assert.deepEqual(parseInline(open), [{ kind: "text", text: open }], open);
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
    { kind: "list", ordered: true, start: 3, items: items("tres", "cuatro") },
    { kind: "list", ordered: false, start: 1, items: items("a", "b") },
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
    '<div class="ag-response"><h4>Plan</h4><ol><li>Uno</li><li>Dos</li></ol></div>',
    "a model's ## sits below the page's own headings",
  );
});

test("a list nests by indentation, with mixed markers, and stops nesting at maxListDepth", () => {
  assert.deepEqual(
    parseBlocks("1. Preparar la mudanza\n   - Reservar el camión\n   - Conseguir cajas\n2. Avisar al edificio"),
    [
      {
        kind: "list",
        ordered: true,
        start: 1,
        items: [
          {
            text: "Preparar la mudanza",
            lists: [{ kind: "list", ordered: false, start: 1, items: items("Reservar el camión", "Conseguir cajas") }],
          },
          { text: "Avisar al edificio", lists: [] },
        ],
      },
    ],
  );
  assert.deepEqual(parseBlocks("- a\n  - b\n    - c\n  - d\n  1. e\n- f"), [
    {
      kind: "list",
      ordered: false,
      start: 1,
      items: [
        {
          text: "a",
          lists: [
            {
              kind: "list",
              ordered: false,
              start: 1,
              items: [
                { text: "b", lists: [{ kind: "list", ordered: false, start: 1, items: items("c") }] },
                ...items("d"),
              ],
            },
            { kind: "list", ordered: true, start: 1, items: items("e") },
          ],
        },
        ...items("f"),
      ],
    },
  ]);
  assert.equal(
    html("- a\n  - b\n- c"),
    '<div class="ag-response"><ul><li>a<ul><li>b</li></ul></li><li>c</li></ul></div>',
  );

  const staircase = Array.from({ length: 500 }, (_, n) => `${" ".repeat(n * 2)}- ${n}`).join("\n");
  const markup = html(staircase);
  let depth = 0;
  let deepest = 0;
  for (const [tag] of markup.matchAll(/<\/?ul>/gu)) {
    depth += tag === "<ul>" ? 1 : -1;
    deepest = Math.max(deepest, depth);
  }
  assert.equal(deepest, maxListDepth, "500 levels of indentation render at most maxListDepth lists deep");
  assert.equal(markup.match(/<li>/gu)?.length, 500, "items past the cap stay, in the deepest list");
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

test("a line without a pipe, such as a --- rule, ends a table and keeps the text after it", () => {
  for (const rule of ["---", "***", "___", "- - -"]) {
    const after = `${rule}\nEjecuta \`ls | sort\`.`;
    const blocks = parseBlocks(`| Paso |\n|---|\n| Listar |\n${after}`);
    assert.deepEqual(blocks[0], { kind: "table", head: ["Paso"], rows: [["Listar"]] }, rule);
    assert.ok(JSON.stringify(blocks.slice(1)).includes("Ejecuta `ls | sort`."), `the line after ${rule} stays whole`);
  }
});

test("a table needs a rule as wide as its header and renders at most maxTableCells cells", () => {
  assert.deepEqual(parseBlocks("| a | b |\n|---|\n| 1 | 2 |"), [
    { kind: "paragraph", text: "| a | b |\n|---|\n| 1 | 2 |" },
  ]);
  assert.deepEqual(parseBlocks("| a |\n|---|---|\n| 1 |"), [{ kind: "paragraph", text: "| a |\n|---|---|\n| 1 |" }]);

  assert.deepEqual(parseBlocks("| Tarea | Día |\n|---|---|\nCajas | Lunes\n| Banco | Martes |\nsolo\n\nfuera"), [
    {
      kind: "table",
      head: ["Tarea", "Día"],
      rows: [
        ["Cajas", "Lunes"],
        ["Banco", "Martes"],
      ],
    },
    { kind: "paragraph", text: "solo" },
    { kind: "paragraph", text: "fuera" },
  ]);
  assert.deepEqual(parseBlocks("Tarea | Día\n--- | :---:\nCajas | Lunes\n- lista"), [
    { kind: "table", head: ["Tarea", "Día"], rows: [["Cajas", "Lunes"]] },
    { kind: "list", ordered: false, start: 1, items: items("lista") },
  ]);

  const table = (columns: number, rows: number) =>
    [`|${" h |".repeat(columns)}`, `|${"-|".repeat(columns)}`, ...Array.from({ length: rows }, () => "|x|")].join("\n");
  const columns = 40;
  const fits = maxTableCells / columns - 1;
  assert.equal(parseBlocks(table(columns, fits))[0]?.kind, "table", "a table at the budget renders");
  assert.deepEqual(parseBlocks(table(columns, fits + 1)), [{ kind: "paragraph", text: table(columns, fits + 1) }]);

  const cellsIn = (markup: string) => markup.match(/<t[hd][\s>]/gu)?.length ?? 0;
  assert.equal(cellsIn(html(table(columns, fits))), maxTableCells);
  const bare = [" h |".repeat(1000), "-|".repeat(1000), ...Array.from({ length: 1000 }, () => "x |")].join("\n");
  for (const markdown of [table(1000, 1000), table(maxTableCells, 0), bare]) {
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
    `[a](${"(".repeat(size)}`,
    Array.from({ length: size / 100 }, (_, n) => `${" ".repeat(n % 40)}- x`).join("\n"),
    "[a](x(".repeat(size / 6),
    "[a](x)".repeat(size / 6),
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
