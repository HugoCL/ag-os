import assert from "node:assert/strict";
import { test } from "node:test";
import { type Checklist, canAdd } from "./app-view.ts";

const list = (count: number, capacity: number, sourced = false): Checklist => ({
  title: "Mudanza",
  items: Array.from({ length: count }, (_, index) => ({ text: `Tarea ${index}`, done: false })),
  ...(sourced ? { private: true as const } : {}),
  capacity,
});

test("a plain list that turned private offers no Añadir at 20, and a seeded list does", () => {
  assert.equal(canAdd(list(20, 20, true)), false, "a sourced flow made it private; its template still holds 20");
  assert.equal(canAdd(list(19, 20, true)), true, "control: below its capacity");
  assert.equal(canAdd(list(20, 100, true)), true, "control: a list seeded from a source holds 100");
  assert.equal(canAdd(list(100, 100, true)), false);
});
