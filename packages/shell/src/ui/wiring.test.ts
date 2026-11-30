import assert from "node:assert/strict";
import { test } from "node:test";
import { fieldWiring, type ModalNode, syncModal, tabAfter } from "./wiring.ts";

test("Tabs arrow keys move to the neighbour and wrap; Home and End jump to the ends", () => {
  const tabs = ["preview", "spec", "access"];
  assert.equal(tabAfter(tabs, "preview", "ArrowRight"), "spec");
  assert.equal(tabAfter(tabs, "access", "ArrowRight"), "preview");
  assert.equal(tabAfter(tabs, "preview", "ArrowLeft"), "access");
  assert.equal(tabAfter(tabs, "spec", "Home"), "preview");
  assert.equal(tabAfter(tabs, "spec", "End"), "access");
  assert.equal(tabAfter(tabs, "spec", "ArrowDown"), undefined);
  assert.equal(tabAfter(tabs, "spec", "Enter"), undefined);
  assert.equal(tabAfter([], "spec", "ArrowRight"), undefined);
});

test("Field labels its control, points it at the hint, and lets an error replace the hint", () => {
  assert.deepEqual(fieldWiring("f1", { hint: false, error: false }), {
    controlId: "f1",
    messageId: undefined,
    invalid: undefined,
  });
  assert.deepEqual(fieldWiring("f1", { hint: true, error: false }), {
    controlId: "f1",
    messageId: "f1-hint",
    invalid: undefined,
  });
  assert.deepEqual(fieldWiring("f1", { hint: true, error: true }), {
    controlId: "f1",
    messageId: "f1-error",
    invalid: true,
  });
  assert.equal(fieldWiring("f1", { id: "email", hint: true, error: false }).controlId, "email");
});

test("Dialog opens as a modal and closes with its open prop, without repeating either call", () => {
  const calls: string[] = [];
  const node: ModalNode = {
    open: false,
    showModal() {
      calls.push("showModal");
      this.open = true;
    },
    close() {
      calls.push("close");
      this.open = false;
    },
  };
  syncModal(node, true);
  syncModal(node, true);
  assert.deepEqual([node.open, calls], [true, ["showModal"]]);
  syncModal(node, false);
  syncModal(node, false);
  assert.deepEqual([node.open, calls], [false, ["showModal", "close"]]);
  node.open = true;
  syncModal(node, false);
  assert.deepEqual(calls, ["showModal", "close", "close"]);
});
