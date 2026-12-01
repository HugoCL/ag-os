import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ShareDialogViewProps } from "./chat-sharing.tsx";
import { loadUi } from "./ui/load.testing.ts";

const { ShareDialogView } = await loadUi<typeof import("./chat-sharing.tsx")>("../chat-sharing.tsx");

const snapshot = {
  title: "Mudanza",
  messages: [
    { role: "user" as const, text: "Organiza una mudanza" },
    { role: "assistant" as const, text: "Aquí tienes una lista." },
  ],
};
const view = (props: Partial<ShareDialogViewProps>) =>
  renderToStaticMarkup(
    createElement(ShareDialogView, {
      kind: "chat",
      sharing: true,
      preview: undefined,
      grants: undefined,
      failure: undefined,
      issued: "",
      copied: false,
      busy: false,
      onRecheck() {},
      onIssue() {},
      onCopy() {},
      onRevoke() {},
      onClose() {},
      ...props,
    }),
  );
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
  const markup = view({ preview: { snapshot, sources: [], version: "v1" } });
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
  const markup = view({ preview: { snapshot, sources: ["Inventario norte", "Proveedores"], version: "v1" } });
  assert.match(markup, /class="ag-alert ag-alert-warning"[\s\S]*Este chat leyó datos de estas fuentes\./);
  assert.match(markup, /<ul aria-label="Fuentes del chat"><li>Inventario norte<\/li><li>Proveedores<\/li><\/ul>/);
  assert.ok(markup.indexOf("Proveedores") < markup.indexOf("Correo del destinatario"));
});

test("sharing an app as a Blueprint says what is and is not shared, and what revoking does", () => {
  const markup = view({
    kind: "blueprint",
    preview: { spec: { version: 1, kind: "checklist", title: "Lista de mudanza" }, version: "v1" },
  });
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
  const markup = view({
    failure: { message: "Las apps con datos de fuentes no se pueden compartir.", ineligible: true },
  });
  assert.match(markup, /<div class="ag-alert ag-alert-warning" role="alert">/);
  assert.match(markup, /Las apps con datos de fuentes no se pueden compartir\./);
  assert.match(markup, />Volver a comprobar<\/button>/);
  assert.deepEqual(actions(markup), [["outline", "Cancelar"]]);
  assert.equal(inkButtons(markup), 0);
  assert.doesNotMatch(markup, /share-email/);
});

test("an error is a destructive Alert; a failed send keeps the preview and the recipient field", () => {
  const failed = view({ failure: { message: "No se pudo cargar la información para compartir.", ineligible: false } });
  assert.match(failed, /<div class="ag-alert ag-alert-destructive" role="alert">/);
  const kept = view({
    preview: { snapshot, sources: [], version: "v1" },
    failure: { message: "Destinatario no disponible.", ineligible: false },
  });
  assert.match(kept, /ag-alert-destructive[\s\S]*Destinatario no disponible\.[\s\S]*share-email/);
  assert.doesNotMatch(kept, /Volver a comprobar/, "the preview is still valid");
  assert.match(
    view({ busy: true, preview: { snapshot, sources: [], version: "v1" } }),
    /aria-disabled="true"[^>]*>Crear enlace privado/,
  );
});

test("after the link is created, the ink button copies it and the footer offers Cerrar", () => {
  const markup = view({ preview: { snapshot, sources: [], version: "v1" }, issued: "http://x/shell/shared-chats/1" });
  assert.match(markup, /role="status">Envía este enlace al destinatario que elegiste\.</);
  const link = markup.match(/<input[^>]*id="share-link"[^>]*>/)?.[0] ?? "";
  assert.match(link, /readOnly=""/i);
  assert.match(link, /value="http:\/\/x\/shell\/shared-chats\/1"/);
  assert.doesNotMatch(markup, /share-email/);
  assert.deepEqual(actions(markup), [
    ["outline", "Cerrar"],
    ["default", "Copiar enlace"],
  ]);
  assert.match(view({ issued: "http://x", copied: true }), /role="status">Enlace copiado\.</);
});

test("the list of shared links offers Revocar acceso on live grants and has no ink button", () => {
  const grant = { title: "Mudanza", recipientEmail: "ana@example.test", createdAt: 0, revokedAt: null };
  const markup = view({
    sharing: false,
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
  assert.match(view({ sharing: false, kind: "blueprint", grants: [] }), /Todavía no has compartido ningún Blueprint\./);
  const failed = view({
    sharing: false,
    failure: { message: "No se pudo cargar la información para compartir.", ineligible: false },
  });
  assert.match(failed, />Reintentar<\/button>/, "a failed list can be loaded again");
});

test("loading is a status line over the shape of what is coming", () => {
  const markup = view({});
  assert.match(markup, /<p class="ag-hint" role="status">Cargando…<\/p>/);
  assert.match(markup, /class="ag-skeleton"/);
});
