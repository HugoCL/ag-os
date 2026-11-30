// Builds dist/gallery.html: every component of the Precise prototype on one page, in each theme.
// It also checks the contrast pairs the guide promises, and fails if one misses.
import fs from "node:fs";
import esbuild from "esbuild";
import { components } from "./catalog.mjs";

const tokens = JSON.parse(fs.readFileSync("tokens.json", "utf8"));
const themes = tokens.color.themes.map((theme) => theme.id);
const colors = Object.fromEntries(tokens.color.tokens.map((token) => [token.name, token.value]));

function resolve(name, theme) {
  const value = typeof colors[name] === "string" ? colors[name] : (colors[name][theme] ?? colors[name][themes[0]]);
  return value.startsWith("{") ? resolve(value.slice(1, -1), theme) : value;
}
function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const channel = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a, b) {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

// [text or mark, grounds it must read on, minimum ratio]
const grounds = ["background", "card", "secondary", "muted"];
const pairs = [
  ["foreground", [...grounds, "signal-soft"], 4.5],
  ["muted-foreground", grounds, 4.5],
  ["signal", grounds, 4.5],
  ["primary-foreground", ["primary"], 4.5],
  ["signal-foreground", ["signal"], 4.5],
  ["code-foreground", ["code"], 4.5],
  ["code-muted", ["code"], 4.5],
  ...["destructive", "success", "warning"].flatMap((status) => [
    [status, ["background", "card", "muted", `${status}-soft`], 4.5],
    [`${status}-foreground`, [status], 4.5],
  ]),
  ["input", ["background", "card"], 3],
  ["ring", ["background", "card", "secondary"], 3],
  ...[1, 2, 3, 4, 5].map((n) => [`chart-${n}`, ["background", "card"], 3]),
];
let checked = 0;
const failures = [];
for (const theme of themes) {
  for (const [foreground, backgrounds, minimum] of pairs) {
    for (const background of backgrounds) {
      checked++;
      const ratio = contrast(resolve(foreground, theme), resolve(background, theme));
      if (ratio < minimum) failures.push(`${theme}: ${foreground} on ${background} is ${ratio.toFixed(2)}, needs ${minimum}`);
    }
  }
}
console.log(`contrast: ${checked} pairs in ${themes.length} themes, ${failures.length} below the minimum`);
if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
if (process.argv.includes("--contrast-only")) process.exit(0);

// tokens.json -> CSS custom properties, one block per theme.
const css = (value, theme) => {
  const v = typeof value === "string" ? value : (value[theme] ?? value[themes[0]]);
  return v.startsWith("{") ? `var(--${v.slice(1, -1)})` : v;
};
const perTheme = [...tokens.color.tokens, ...tokens.shadow.tokens];
const tokensCss = [
  ...tokens.type.fonts.map(
    (font) => `@font-face{font-family:"${font.family}";src:url("../${font.file}") format("woff2");font-weight:${font.weight};font-display:swap}`,
  ),
  ...themes.map(
    (theme, index) =>
      `${index ? "" : ":root,"}[data-theme="${theme}"]{${perTheme.map((token) => `--${token.name}:${css(token.value, theme)}`).join(";")}}`,
  ),
  `:root{${[...tokens.spacing.tokens, ...tokens.radius.tokens].map((token) => `--${token.name}:${token.value}`).join(";")};${Object.entries(tokens.type.families).map(([key, stack]) => `--font-${key}:${stack}`).join(";")}}`,
].join("\n");

const jsx = { jsx: "transform", jsxFactory: "React.createElement", jsxFragment: "React.Fragment", charset: "utf8" };
const bundle = esbuild.buildSync({ entryPoints: ["src/index.jsx"], bundle: true, format: "iife", write: false, ...jsx }).outputFiles[0].text;
const inline = (script) => script.replace(/<\/script/gi, "<\\/script");
const escape = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;");
const groups = [...new Set(components.map((component) => component[1]))];

const sections = components
  .map(([name, group, , stack, guideline, preview]) => {
    const code = esbuild.transformSync(preview, { loader: "jsx", ...jsx }).code;
    return `<section id="${name}"><header><h2>${name}</h2><span>${group}</span></header>
<div class="demo"><div class="mount${stack ? " stack" : ""}" id="mount-${name}"></div></div>
<details><summary>Guideline</summary><pre>${escape(guideline)}</pre></details>
<script>(function(){var A=window.AgOS;function render(el){ReactDOM.createRoot(document.getElementById("mount-${name}")).render(el)}
${inline(code)}})();</script></section>`;
  })
  .join("\n");

const page = `<!doctype html>
<html lang="es" data-theme="${themes[0]}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Precise gallery</title>
<style>
${tokensCss}
${fs.readFileSync("src/components.css", "utf8")}
body{margin:0;background:var(--background);color:var(--foreground);font:400 0.875rem/1.5 var(--font-sans);-webkit-font-smoothing:antialiased}
::selection{background:var(--signal);color:var(--signal-foreground)}
.bar{position:sticky;top:0;z-index:50;display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-3);padding:var(--space-3) var(--space-5);border-bottom:1px solid var(--border);background:var(--background)}
.bar strong{margin-right:auto;font:600 0.9375rem/1.4 var(--font-heading)}
.bar a{color:var(--muted-foreground);font-size:0.8125rem}
section{padding:var(--space-6) var(--space-5);border-bottom:1px solid var(--border)}
section>header{display:flex;align-items:baseline;gap:var(--space-3);margin-bottom:var(--space-4)}
section h2{margin:0;font:600 1.25rem/1.25 var(--font-heading);letter-spacing:-0.02em}
section>header span{color:var(--muted-foreground);font:500 0.65625rem/1.5 var(--font-mono);letter-spacing:0.07em;text-transform:uppercase}
.demo{padding:20px}
.mount{display:flex;flex-wrap:wrap;align-items:flex-start;gap:var(--space-3)}
.mount.stack{flex-direction:column;flex-wrap:nowrap;align-items:stretch;max-width:44rem}
details{margin-top:var(--space-4);color:var(--muted-foreground);font-size:0.8125rem}
summary{cursor:pointer}
pre{max-width:80ch;white-space:pre-wrap;font:400 0.8125rem/1.6 var(--font-sans);color:var(--foreground)}
</style>
</head>
<body>
<div class="bar"><strong>Precise</strong>
${groups.map((group) => `<a href="#${components.find((component) => component[1] === group)[0]}">${group}</a>`).join("")}
<span class="ag-segment">${tokens.color.themes.map((theme, index) => `<label><input type="radio" name="theme" value="${theme.id}"${index ? "" : " checked"}>${theme.name}</label>`).join("")}</span>
</div>
<script>${inline(fs.readFileSync("node_modules/react/umd/react.production.min.js", "utf8"))}</script>
<script>${inline(fs.readFileSync("node_modules/react-dom/umd/react-dom.production.min.js", "utf8"))}</script>
<script>${inline(bundle)}</script>
${sections}
<script>
document.querySelectorAll("input[name=theme]").forEach(function (input) {
  input.addEventListener("change", function () { document.documentElement.dataset.theme = input.value; });
});
</script>
</body>
</html>
`;
fs.mkdirSync("dist", { recursive: true });
fs.writeFileSync("dist/gallery.html", page);
console.log(`gallery: ${components.length} components in dist/gallery.html (${Math.round(page.length / 1024)} KB)`);
