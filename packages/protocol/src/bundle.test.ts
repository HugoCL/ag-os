import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalBundle, StoreInputError } from "./index.ts";

const file = (path: string) => ({ path, bytes: new TextEncoder().encode(path) });

test("refuses a bundle where one path is a file and a directory prefix of another", () => {
  for (const paths of [
    ["a", "a/b.js"],
    ["a/b.js", "a"],
    ["a", "a/b/c.js"],
    ["a/b", "a/b/c.js", "a/d.js"],
  ]) {
    assert.throws(
      () => canonicalBundle(paths[0], paths.map(file)),
      (error) => error instanceof StoreInputError && /ruta/i.test(error.message),
      paths.join(", "),
    );
  }
});

test("accepts sibling paths that only share a name prefix", () => {
  const paths = ["a", "a.js", "a-b/c.js", "ab/c.js"];
  assert.ok(canonicalBundle("a", paths.map(file)).id);
});
