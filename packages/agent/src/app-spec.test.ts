import assert from "node:assert/strict";
import { test } from "node:test";
import { appSpecSchema } from "./app-spec.ts";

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
