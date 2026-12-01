import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { GrantsState, LinkState, ShareTarget } from "./chat-sharing.tsx";
import { loadUi } from "./ui/load.testing.ts";

const { ShareLinkView, ShareGrantsView } = await loadUi<typeof import("./chat-sharing.tsx")>("../chat-sharing.tsx");

const snapshot = {
  title: "Mudanza",
  messages: [
    { role: "user" as const, text: "Organiza una mudanza" },
    { role: "assistant" as const, text: "Aquí tienes una lista." },
  ],
};
const chatPreview = { snapshot, sources: [], version: "v1" };
const linkView = (state: LinkState, kind: ShareTarget["kind"] = "chat") =>
  renderToStaticMarkup(
    createElement(ShareLinkView, { kind, state, onRecheck() {}, onIssue() {}, onCopy() {}, onClose() {} }),
  );
const grantsView = (state: GrantsState, kind: ShareTarget["kind"] = "chat") =>
  renderToStaticMarkup(createElement(ShareGrantsView, { kind, state, onRetry() {}, onRevoke() {}, onClose() {} }));
const footer = (markup: string) => markup.slice(markup.indexOf('<footer class="ag-dialog-footer">'));
/** Each button in the footer as its variant and words. */
const actions = (markup: string) =>
  [
    ...footer(markup).matchAll(
      /<button[^>]*class="ag-btn ag-btn-(\w+)[^"]*"[^>]*>(?:<svg[\s\S]*?<\/svg>)?([^<]+)<\/button>/g,
    ),
  ].map(([, variant, label]) => [variant, label]);
const inkButtons = (markup: string) => markup.match(/class="ag-btn ag-btn-default/g)?.length ?? 0;

test("sharing a chat says what the copy includes before the recipient, and one ink button names the outcome", () => {
  const markup = linkView({ step: "recipient", preview: chatPreview, sending: false });
  const terms = markup.indexOf("Se compartirá solo esta copia de texto.");
  assert.ok(terms > 0 && terms < markup.indexOf("Correo del destinatario"), "the terms come before the recipient");
  assert.ok(markup.indexOf('id="share-preview-title"') < markup.indexOf("Correo del destinatario"));
  assert.match(markup, /<form id="share-form">/);
  assert.match(markup, /<input[^>]*id="share-email"[^>]*name="email"/);
  assert.match(markup, /El destinatario debe haber iniciado sesión en tu organización\./);
  assert.deepEqual(actions(markup), [
    ["outline", "Cancelar"],
    ["default", "Crear enlace privado"],
  ]);
  assert.match(footer(markup), /<button type="submit" class="ag-btn ag-btn-default ag-btn-md" form="share-form">/);
  assert.equal(inkButtons(markup), 1);
  assert.match(markup, /<section class="share-preview" aria-labelledby="share-preview-title" tabindex="0">/);
});

test("a chat that read sources names them in a warning before the recipient", () => {
  const markup = linkView({
    step: "recipient",
    preview: { snapshot, sources: ["Inventario norte", "Proveedores"], version: "v1" },
    sending: false,
  });
  assert.match(markup, /class="ag-alert ag-alert-warning"[\s\S]*Este chat leyó datos de estas fuentes\./);
  assert.match(markup, /<ul aria-label="Fuentes del chat"><li>Inventario norte<\/li><li>Proveedores<\/li><\/ul>/);
  assert.ok(markup.indexOf("Proveedores") < markup.indexOf("Correo del destinatario"));
});

test("sharing an app as a Blueprint says what is and is not shared, and what revoking does", () => {
  const markup = linkView(
    {
      step: "recipient",
      preview: { spec: { version: 1, kind: "checklist", title: "Lista de mudanza" }, version: "v1" },
      sending: false,
    },
    "blueprint",
  );
  assert.match(markup, /Compartir como Blueprint/);
  assert.ok(
    markup.indexOf("No se compartirán tus tareas ni tu historial.") < markup.indexOf("Correo del destinatario"),
  );
  assert.ok(
    markup.indexOf("Las copias ya instaladas seguirán funcionando.") < markup.indexOf("Correo del destinatario"),
  );
  assert.match(markup, /Lista de tareas vacía · Versión 1/);
  assert.deepEqual(actions(markup), [
    ["outline", "Cancelar"],
    ["default", "Crear enlace privado"],
  ]);
});

test("an ineligible chat or app says why in a warning Alert, offers to check again, and has no ink button", () => {
  const markup = linkView({
    step: "unavailable",
    failure: { message: "Las apps con datos de fuentes no se pueden compartir.", ineligible: true },
  });
  assert.match(markup, /<div class="ag-alert ag-alert-warning" role="alert">/);
  assert.match(markup, /Las apps con datos de fuentes no se pueden compartir\./);
  assert.match(
    markup,
    /<button type="button" class="ag-btn ag-btn-outline ag-btn-sm" id="share-recheck">Volver a comprobar<\/button>/,
  );
  assert.deepEqual(actions(markup), [["outline", "Cancelar"]]);
  assert.equal(inkButtons(markup), 0);
  assert.doesNotMatch(markup, /share-email/);
});

test("an error is a destructive Alert; a failed send keeps the preview and the recipient field", () => {
  const failed = linkView({
    step: "unavailable",
    failure: { message: "No se pudo cargar la información para compartir.", ineligible: false },
  });
  assert.match(failed, /<div class="ag-alert ag-alert-destructive" role="alert">/);
  const kept = linkView({
    step: "recipient",
    preview: chatPreview,
    sending: false,
    failure: { message: "Destinatario no disponible.", ineligible: false },
  });
  assert.match(kept, /ag-alert-destructive[\s\S]*Destinatario no disponible\.[\s\S]*share-email/);
  assert.doesNotMatch(kept, /Volver a comprobar/, "the preview is still valid");
  assert.match(
    linkView({ step: "recipient", preview: chatPreview, sending: true }),
    /aria-disabled="true"[^>]*>Crear enlace privado/,
  );
});

test("after the link is created, the ink button copies it and the footer offers Cerrar", () => {
  const issued = {
    step: "issued",
    preview: chatPreview,
    link: "http://x/shell/shared-chats/1",
    copied: false,
  } as const;
  const markup = linkView(issued);
  assert.match(markup, /role="status">Envía este enlace al destinatario que elegiste\.</);
  const link = markup.match(/<input[^>]*id="share-link"[^>]*>/)?.[0] ?? "";
  assert.match(link, /readOnly=""/i);
  assert.match(link, /value="http:\/\/x\/shell\/shared-chats\/1"/);
  assert.doesNotMatch(markup, /share-email/);
  assert.deepEqual(actions(markup), [
    ["outline", "Cerrar"],
    ["default", "Copiar enlace"],
  ]);
  assert.match(linkView({ ...issued, copied: true }), /role="status">Enlace copiado\.</);
});

test("the list of shared links offers Revocar acceso on live grants and has no ink button", () => {
  const grant = { title: "Mudanza", recipientEmail: "ana@example.test", createdAt: 0, revokedAt: null };
  const markup = grantsView({
    step: "listed",
    revoking: false,
    grants: [
      { ...grant, id: "11111111-aaaa" },
      { ...grant, id: "22222222-bbbb", revokedAt: 1 },
    ],
  });
  assert.match(markup, /Accesos compartidos/);
  assert.match(markup, /<li data-grant="11111111-aaaa" tabindex="-1">[\s\S]*?ag-btn-destructive[^>]*>Revocar acceso/);
  assert.match(
    markup,
    /<li data-grant="22222222-bbbb" tabindex="-1">[\s\S]*?<span class="ag-badge ag-badge-neutral">Acceso revocado/,
  );
  assert.match(markup, /Ref\. 11111111/);
  assert.deepEqual(actions(markup), [["outline", "Cerrar"]]);
  assert.equal(inkButtons(markup), 0);
  assert.match(
    grantsView({ step: "listed", revoking: false, grants: [] }, "blueprint"),
    /Todavía no has compartido ningún Blueprint\./,
  );
  const failed = grantsView({
    step: "failed",
    failure: { message: "No se pudo cargar la información para compartir.", ineligible: false },
  });
  assert.match(failed, />Reintentar<\/button>/, "a failed list can be loaded again");
  const revoking = grantsView({ step: "listed", revoking: true, grants: [{ ...grant, id: "11111111-aaaa" }] });
  assert.match(revoking, /aria-disabled="true"[^>]*>Revocar acceso/);
  const refused = grantsView({
    step: "listed",
    revoking: false,
    grants: [{ ...grant, id: "11111111-aaaa" }],
    failure: { message: "No se pudo revocar el acceso.", ineligible: false },
  });
  assert.match(refused, /ag-alert-destructive[\s\S]*No se pudo revocar el acceso\.[\s\S]*data-grant="11111111-aaaa"/);
  assert.doesNotMatch(refused, /Reintentar/, "the list is still there; Revocar acceso is the retry");
});

test("loading is a status line over the shape of what is coming", () => {
  for (const markup of [linkView({ step: "loading" }), grantsView({ step: "loading" })]) {
    assert.match(markup, /<p class="ag-hint" role="status">Cargando…<\/p>/);
    assert.match(markup, /class="ag-skeleton"/);
    assert.doesNotMatch(markup, /ag-btn-default/);
  }
});
