import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AppDraft } from "./apps.tsx";
import { loadUi } from "./ui/load.testing.ts";

const { AppDraftPanel, AppList } = await loadUi<typeof import("./apps.tsx")>("../apps.tsx");

const draft: AppDraft = {
  id: "d1",
  state: "previewed",
  spec: {
    version: 1,
    kind: "checklist",
    title: "Lista de mudanza",
    items: ["Reserva el transporte", "Consigue cajas"],
  },
  appId: null,
};
const panel = (overrides: Partial<AppDraft> = {}, externallySourced = false) =>
  renderToStaticMarkup(
    createElement(AppDraftPanel, {
      draft: { ...draft, ...overrides },
      externallySourced,
      onBack() {},
      onCancel() {},
    }),
  );
const buttons = (markup: string) =>
  [...markup.matchAll(/<button[^>]*>(?:<[^>]+>)*([^<]+)<\/button>/g)].map(([, label]) => label);

test("a form draft previews read-only fields and matching table headers", () => {
  const markup = panel({
    spec: {
      version: 2,
      title: "Operaciones",
      sections: [
        {
          columns: [
            {
              blocks: [
                {
                  kind: "form",
                  binding: "state",
                  collection: "incidents",
                  title: "Registrar",
                  fields: [
                    { kind: "text", label: "Incidencia" },
                    { kind: "text", label: "Servicio" },
                    { kind: "select", label: "Impacto", options: ["Alto", "Bajo"] },
                  ],
                },
                { kind: "table", binding: "state", collection: "incidents", title: "Incidencias" },
              ],
            },
          ],
        },
      ],
    },
  });
  assert.match(markup, /Incidencia · Servicio · Impacto/);
  assert.match(markup, /<section class="composition-table" tabindex="0" role="region" aria-label="Incidencias">/);
  assert.match(markup, /<th scope="col">Incidencia<\/th><th scope="col">Servicio<\/th><th scope="col">Impacto<\/th>/);
  assert.doesNotMatch(markup, /<input|role="combobox"/);
});

test("a draft is an Artifact: its title, a signal Borrador badge, the trust line and the decision in its footer", () => {
  const markup = panel();
  assert.match(
    markup,
    /^<section class="ag-artifact ag-draft" aria-labelledby="app-draft-heading" aria-describedby="[^"]+">/,
  );
  assert.match(markup, /<h2 class="ag-artifact-title" id="app-draft-heading" tabindex="-1">Lista de mudanza<\/h2>/);
  assert.match(markup, /<span class="ag-badge ag-badge-signal">Borrador<\/span>/);
  assert.match(markup, /<p class="ag-hint" id="[^"]+">Solo lectura\. No se ha creado ninguna app\.<\/p>/);
  assert.match(markup, /<ul class="ag-checklist"><li>Reserva el transporte<\/li><li>Consigue cajas<\/li><\/ul>/);
  assert.doesNotMatch(markup, /<input/, "a draft's rows are not controls");
  assert.match(markup, /<div class="ag-artifact-body" tabindex="0">/, "a keyboard can reach and scroll a long draft");
  const footer = markup.slice(markup.indexOf('<footer class="ag-artifact-footer">'));
  assert.deepEqual(buttons(footer), ["Cancelar borrador", "Crear app"]);
  assert.deepEqual(buttons(markup.slice(0, markup.indexOf("</header>"))), ["Volver al chat"]);
});

test("a draft that cannot become an app offers only Cancelar borrador, and a lost source selection hides its rows", () => {
  const external = panel({}, true);
  assert.match(external, /Este chat usó fuentes externas; no se puede crear la app\./);
  assert.deepEqual(buttons(external.slice(external.indexOf("<footer"))), ["Cancelar borrador"]);

  const lost = panel({ sourced: true, spec: { ...draft.spec, items: [] } as unknown as AppDraft["spec"] });
  assert.match(lost, /La selección de la fuente ya no está disponible\./);
  assert.doesNotMatch(lost, /ag-checklist/);
  assert.deepEqual(buttons(lost.slice(lost.indexOf("<footer"))), ["Cancelar borrador"]);

  assert.match(panel({ sourced: true }), /Solo estas filas se copiarán a tu app privada\./);
});

const list = (props: Partial<Parameters<typeof AppList>[0]> = {}) =>
  renderToStaticMarkup(
    createElement(AppList, { apps: undefined, failed: false, onRetry() {}, onCreate: undefined, ...props }),
  );

test("the app list loads behind a status line and the shape of two cards", () => {
  const markup = list();
  assert.match(markup, /<p class="ag-hint" role="status">Cargando apps…<\/p>/);
  assert.equal(markup.match(/class="ag-skeleton"/g)?.length, 2);
  assert.doesNotMatch(markup, /Crear app/, "nothing to create from until the list is known");
});

test("a failed load is a destructive Alert with Reintentar, and a list loaded earlier stays beside it", () => {
  const failed = list({ failed: true });
  assert.match(failed, /<div class="ag-alert ag-alert-destructive" role="alert">/);
  assert.match(failed, /No se pudieron cargar las apps\./);
  assert.deepEqual(buttons(failed), ["Reintentar"]);
  assert.doesNotMatch(failed, /Cargando apps/);
  assert.match(list({ failed: true, apps: [{ id: "a1", name: "Lista" }] }), /class="ag-app"/);
});

test("each app is an AppCard: private, and marked when it has effective source requirements", () => {
  const markup = list({
    apps: [
      { id: "a1", name: "Lista de mudanza" },
      { id: "a2", name: "Inventario", private: true },
    ],
    onCreate() {},
  });
  const cards = markup.split("<li>").slice(1);
  assert.equal(cards.length, 2);
  assert.match(cards[0] ?? "", /href="\/shell\/apps\/a1"/);
  assert.match(cards[0] ?? "", />Privada</);
  assert.doesNotMatch(cards[0] ?? "", /Con datos de fuentes/);
  assert.match(cards[1] ?? "", /ag-badge-warning[^>]*>[\s\S]*Con datos de fuentes/);
  assert.deepEqual(buttons(markup), ["Crear app"]);
  assert.match(list({ apps: [] }), /<p class="ag-muted">Aún no tienes apps\.<\/p>/);
});
