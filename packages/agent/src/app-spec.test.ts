import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import * as specs from "./app-spec.ts";

const { appSpecSchema } = specs;

const spec = { version: 1, kind: "checklist", title: " Mudanza ", items: [" Cajas "] };

test("an AppSpec is a bounded versioned checklist, not code or grants", () => {
  assert.deepEqual(appSpecSchema.parse(spec), { ...spec, title: "Mudanza", items: ["Cajas"] });
  for (const changes of [
    { version: 2 },
    { kind: "summary" },
    { title: "" },
    { title: "x".repeat(81) },
    { items: [] },
    { items: [" "] },
    { items: ["x".repeat(121)] },
    { items: Array(21).fill("Caja") },
    { code: "export default {}" },
    { grants: ["NETWORK"] },
  ]) {
    assert.equal(appSpecSchema.safeParse({ ...spec, ...changes }).success, false);
  }
});

test("an AppSpec composes catalog blocks without code or live values", () => {
  const blocks = [
    { kind: "stat", title: "Ingresos", binding: "sales", metric: "revenue" },
    { kind: "table", title: "Incidencias", binding: "state", collection: "incidents" },
    { kind: "form", title: "Nueva incidencia", binding: "state", collection: "incidents", label: "Descripción" },
  ];
  const spec = { version: 2, title: "Operaciones", sections: [{ columns: [{ blocks }] }] };
  assert.deepEqual(appSpecSchema.parse(spec), spec);
  for (const block of [
    { kind: "iframe" },
    { ...blocks[0], value: 4500 },
    { ...blocks[0], endpoint: "https://example.test" },
    { ...blocks[2], binding: "sales" },
  ]) {
    assert.equal(appSpecSchema.safeParse({ ...spec, sections: [{ columns: [{ blocks: [block] }] }] }).success, false);
  }
  assert.equal(appSpecSchema.safeParse({ ...spec, sections: Array(9).fill(spec.sections[0]) }).success, false);
});

test("sales filters name distinct snapshot fields, not options or values", () => {
  const filters = { kind: "filters", title: "Filtros", binding: "sales", fields: ["region", "month"] };
  const parse = (block: unknown) =>
    specs.compositionSpecSchema.safeParse({
      version: 2,
      title: "Ventas",
      sections: [{ columns: [{ blocks: [block] }] }],
    });
  const result = parse(filters);
  assert.equal(result.success, true);
  if (result.success) assert.equal(specs.usesSales(result.data), true);
  for (const invalid of [
    { ...filters, binding: "state" },
    { ...filters, fields: [] },
    { ...filters, fields: ["region", "region"] },
    { ...filters, fields: ["revenue"] },
    { ...filters, options: ["Norte"] },
  ]) {
    assert.equal(parse(invalid).success, false);
  }
});

test("multi-field forms bound labels, options and collection row shape", () => {
  const form = {
    kind: "form",
    title: "Registrar",
    binding: "state",
    collection: "incidents",
    fields: [
      { kind: "text", label: "Incidencia" },
      { kind: "select", label: "Impacto", options: ["Alto", "Bajo"] },
    ],
  };
  const parse = (...blocks: unknown[]) =>
    specs.compositionSpecSchema.safeParse({ version: 2, title: "App", sections: [{ columns: [{ blocks }] }] });
  assert.equal(parse(form).success, true);
  for (const fields of [
    [],
    Array(7).fill(form.fields[0]),
    [form.fields[0], form.fields[0]],
    [{ kind: "select", label: "Impacto", options: ["Alto", " Alto "] }],
    [{ kind: "select", label: "Impacto", options: Array(13).fill("Alto") }],
  ]) {
    assert.equal(parse({ ...form, fields }).success, false);
  }
  assert.equal(parse({ ...form, label: "Antiguo" }).success, false);
  assert.equal(parse(form, form).success, false);
  assert.equal(
    parse(form, { kind: "checklist", title: "Tareas", binding: "state", collection: "incidents", items: [] }).success,
    false,
  );
});

test("detail and board bind to writable records in the same collection", () => {
  const state = { binding: "state", collection: "requests" };
  const form = {
    ...state,
    kind: "form",
    title: "Nueva solicitud",
    fields: [
      { kind: "text", label: "Solicitud" },
      { kind: "select", label: "Estado", options: ["Nueva", "Resuelta"] },
    ],
  };
  const table = { ...state, kind: "table", title: "Solicitudes" };
  const detail = { ...state, kind: "detail", title: "Detalle" };
  const board = { ...state, kind: "board", title: "Tablero", statusField: "Estado" };
  const valid = (...blocks: unknown[]) =>
    specs.localCompositionSpecSchema.safeParse({
      version: 2,
      title: "Solicitudes",
      sections: [{ columns: [{ blocks }] }],
    }).success;
  assert.equal(valid(form, table, detail, board), true);
  assert.equal(valid(form, board), true);
  assert.equal(valid(form, detail), false);
  assert.equal(valid(table, detail), false);
  assert.equal(valid(form, table, { ...detail, collection: "others" }), false);
  assert.equal(valid(form, { ...board, statusField: "Solicitud" }), false);
  assert.equal(valid(form, board, board), false);
});

test("the model schema requires exactly one form shape", () => {
  const schema = z.toJSONSchema(specs.compositionSpecSchema, { target: "draft-7" });
  const variants: unknown[] = [];
  function visit(value: unknown) {
    if (!value || typeof value !== "object") return;
    const node = value as {
      properties?: { kind?: { const?: string } };
      required?: string[];
      additionalProperties?: boolean;
    };
    if (node.properties?.kind?.const === "form") {
      assert.equal(node.additionalProperties, false);
      const keys = Object.keys(node.properties);
      const required = node.required ?? [];
      variants.push({
        allows: keys.filter((key) => key === "label" || key === "fields"),
        requires: required.filter((key) => key === "label" || key === "fields"),
      });
    }
    for (const child of Object.values(value)) visit(child);
  }
  visit(schema);
  assert.deepEqual(variants, [
    { allows: ["label"], requires: ["label"] },
    { allows: ["fields"], requires: ["fields"] },
  ]);
});

test("sales snapshots accept bounded numbers, not numeric strings or duplicate rows", () => {
  const row = { month: "2026-01", region: "Norte", revenue: 12500, target: 15000, orders: 30 };
  assert.equal(specs.salesSnapshotSchema.safeParse({ rows: [row] }).success, true);
  assert.equal(specs.salesSnapshotSchema.safeParse({ rows: [{ ...row, revenue: "12500" }] }).success, false);
  assert.equal(specs.salesSnapshotSchema.safeParse({ rows: [row, row] }).success, false);
});
