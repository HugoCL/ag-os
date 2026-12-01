import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const sheets = readdirSync(new URL(".", import.meta.url), { recursive: true, encoding: "utf8" })
  .filter((path) => path.endsWith(".css"))
  .sort();

/** Each declaration outside `@font-face`, with its stylesheet, so a failure names where it is. */
function declarations(path: string) {
  const css = readFileSync(new URL(path, import.meta.url), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/@font-face\s*\{[^}]*\}/g, "");
  return [...css.matchAll(/([\w-]+)\s*:\s*([^;{}]+);/g)].map(([, property = "", value = ""]) => ({
    at: `${path}: ${property}: ${value.trim()}`,
    property,
    value: value.trim(),
  }));
}

/** A length inside `calc()` is scaled from a token, so only what is left outside `var()` and `calc()` counts. */
const outsideTokens = (value: string) => value.replace(/var\([^)]*\)/g, "").replace(/calc\([^)]*\)/g, "");
const colour =
  /#[\da-f]{3,8}\b|\b(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix)\(|\b(white|black|gr[ae]y|red|blue|green)\b/i;
const fontName = /"|'|\b(serif|sans-serif|monospace|system-ui|ui-\w+)\b/;

test("the Shell's stylesheets take colours, shadow colours included, radii and fonts from tokens", () => {
  assert.ok(sheets.includes("ui/ui.css"), "found the stylesheets");
  const found = sheets.flatMap(declarations).filter(({ property, value }) => {
    if (/radius/.test(property)) return /\d(px|rem|em)\b/.test(outsideTokens(value));
    if (property === "font" || property === "font-family") return fontName.test(value);
    return colour.test(value);
  });
  assert.deepEqual(
    found.map(({ at }) => at),
    [],
  );
});
