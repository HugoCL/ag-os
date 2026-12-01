import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const packageRoot = new URL("../", import.meta.url);

const sheets = readdirSync(packageRoot, { recursive: true, encoding: "utf8" })
  .filter((path) => path.endsWith(".css") && !/(^|\/)(node_modules|dist)\//.test(path))
  .sort();

/** Each declaration outside `@font-face`, with its stylesheet, so a failure names where it is. */
function declarations(path: string, css: string) {
  const source = css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/@font-face\s*\{[^}]*\}/g, "");
  return [...source.matchAll(/([\w-]+)\s*:\s*([^;{}]+?)\s*(?=[;}])/g)].map(([, property = "", value = ""]) => ({
    at: `${path}: ${property}: ${value}`,
    property,
    value,
  }));
}

const namedColours = new Set(
  (
    "aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown " +
    "burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan " +
    "darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid " +
    "darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet " +
    "deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro " +
    "ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki " +
    "lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow " +
    "lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray " +
    "lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine " +
    "mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise " +
    "mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab " +
    "orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru " +
    "pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown " +
    "seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan " +
    "teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen"
  ).split(" "),
);
const colourFunction = /#[\da-f]{3,8}\b|\b(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix)\(/i;
const tokenOnly = (value: string) => value.replace(/var\(--[\w-]+\)/g, "");

/** Why a declaration breaks the token contract, or undefined when it reads its values from tokens. */
function violation(property: string, value: string): string | undefined {
  if (colourFunction.test(value)) return "literal colour";
  const words =
    tokenOnly(value)
      .toLowerCase()
      .match(/[a-z]+/g) ?? [];
  if (words.some((word) => namedColours.has(word))) return "named colour";
  if (/radius/.test(property) && /\d(px|rem|em)\b/.test(tokenOnly(value))) return "literal radius";
  if (property === "font-family" && !/^(inherit|var\(--font-[\w-]+\))$/.test(value)) return "font name";
  const sizes = value.replace(/\b(clamp|calc|min|max)\([^)]*\)/g, "");
  if (property === "font" && value !== "inherit" && !/^[^"',]*var\(--font-[\w-]+\)$/.test(sizes)) return "font name";
  return undefined;
}

test("the guard rejects literal colours, radii and font names in any form", () => {
  const css = [
    ".a { color: #fff }",
    ".b { color: rebeccapurple; }",
    ".c { font-family: Arial; }",
    '.d { font: 400 1rem / 1.5 "Inter", var(--font-sans); }',
    ".e { border-radius: calc(2rem + 1px); }",
    ".f { border-radius: var(--radius, 4px); }",
    ".g { box-shadow: 0 1px 2px rgb(0 0 0 / 0.2); }",
  ].join("\n");
  const found = declarations("fixture.css", css).filter(({ property, value }) => violation(property, value));
  assert.equal(found.length, 7, found.map(({ at }) => at).join("\n"));
});

test("the guard accepts values read from tokens", () => {
  const css = [
    ".a { color: var(--foreground); border: 1px solid var(--input); }",
    ".b { border-radius: calc(var(--radius) + var(--ag-inset)); }",
    ".c { font: 600 1rem / 1 var(--font-heading); font: 500 clamp(2rem, 8vw, 3rem) / 1.04 var(--font-heading); }",
    ".d { font: inherit; font-family: var(--font-mono); }",
    ".e { color: var(--tone, currentColor); border-radius: 28%; }",
  ].join("\n");
  const found = declarations("fixture.css", css).filter(({ property, value }) => violation(property, value));
  assert.deepEqual(
    found.map(({ at }) => at),
    [],
  );
});

test("the Shell's stylesheets take colours, shadow colours included, radii and fonts from tokens", () => {
  assert.ok(sheets.includes("src/ui/ui.css"), "found the stylesheets");
  const found = sheets
    .flatMap((path) => declarations(path, readFileSync(new URL(path, packageRoot), "utf8")))
    .filter(({ property, value }) => violation(property, value));
  assert.deepEqual(
    found.map(({ at }) => at),
    [],
  );
});
