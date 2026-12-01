import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { loadUi } from "./load.testing.ts";
import type { AppCardProps } from "./shell.tsx";

const { AppCard } = await loadUi<typeof import("./shell.tsx")>("shell.tsx");
const { Icon } = await loadUi<typeof import("./icon.tsx")>("icon.tsx");
const svg = (name: string) => renderToStaticMarkup(createElement(Icon, { name: name as "lock", size: 12 }));
const card = (props: Partial<AppCardProps> = {}) =>
  renderToStaticMarkup(createElement(AppCard, { name: "lista de mudanza", ...props }));
/** Each badge as its tone, the markup of its icon, and its words. */
const badges = (markup: string) =>
  [...markup.matchAll(/<span class="ag-badge ag-badge-(\w+)">(<svg[\s\S]*?<\/svg>)?([^<]+)<\/span>/g)].map(
    ([, tone, icon, label]) => [tone, icon, label],
  );

test("an app card's mark is the app's initial, and its name is the link", () => {
  const markup = card({ href: "/shell/apps/a1" });
  assert.match(markup, /<span class="ag-app-mark" aria-hidden="true">L<\/span>/);
  assert.match(
    markup,
    /<h2 class="ag-card-title"><a href="\/shell\/apps\/a1" class="ag-app-link">lista de mudanza<\/a><\/h2>/,
  );
  assert.match(card(), /<span class="ag-app-link">lista de mudanza<\/span>/, "without href the name is not a link");
});

test("visibility is written out with an icon, and private is the default", () => {
  assert.deepEqual(badges(card()), [["neutral", svg("lock"), "Privada"]]);
  assert.deepEqual(badges(card({ visibility: "shared" })), [["primary", svg("users"), "Compartida"]]);
  assert.deepEqual(badges(card({ visibility: "blueprint" })), [["primary", svg("blocks"), "Blueprint"]]);
});

test("an app with effective source requirements carries a warning badge beside its visibility", () => {
  assert.deepEqual(badges(card({ sourced: true })), [
    ["neutral", svg("lock"), "Privada"],
    ["warning", svg("database"), "Con datos de fuentes"],
  ]);
  assert.doesNotMatch(card({ sourced: false }), /Con datos de fuentes/);
});
