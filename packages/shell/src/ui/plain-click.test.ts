import assert from "node:assert/strict";
import { test } from "node:test";
import { isPlainClick } from "./plain-click.ts";

test("only an unmodified primary click stays in the Shell; modified and middle clicks keep the browser default", () => {
  const plain = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false };
  assert.equal(isPlainClick(plain), true);
  for (const changes of [
    { button: 1 },
    { button: 2 },
    { metaKey: true },
    { ctrlKey: true },
    { shiftKey: true },
    { altKey: true },
  ]) {
    assert.equal(isPlainClick({ ...plain, ...changes }), false, JSON.stringify(changes));
  }
});
