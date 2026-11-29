import assert from "node:assert/strict";
import { test } from "node:test";
import { uiSurfaceSchema } from "./ui-surface.ts";

test("the UI catalog accepts only bounded version 1 content", () => {
  const block = { kind: "checklist", title: "Mudanza", items: ["Consigue cajas"] };
  const surface = { version: 1, blocks: [{ kind: "summary", title: "Plan", text: "Empieza hoy" }, block] };
  assert.deepEqual(uiSurfaceSchema.parse(surface), surface);
  for (const invalid of [
    { ...surface, version: 2 },
    { ...surface, action: "install" },
    { ...surface, blocks: [] },
    { ...surface, blocks: Array.from({ length: 5 }, () => block) },
    { ...surface, blocks: [{ kind: "iframe", title: "No se admite" }] },
    { ...surface, blocks: [{ ...block, url: "https://example.test" }] },
    { ...surface, blocks: [{ ...block, title: "x".repeat(81) }] },
    { ...surface, blocks: [{ ...block, items: [" "] }] },
  ]) {
    assert.equal(uiSurfaceSchema.safeParse(invalid).success, false);
  }
});
