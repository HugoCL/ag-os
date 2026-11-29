import assert from "node:assert/strict";
import { test } from "node:test";
import { scopeSourceSelection, sourcesForRetry } from "./source-selection.ts";

test("changing the workspace of a draft clears its source selection", () => {
  const selected = { workspaceId: "alpha", ids: ["inventory"] };
  assert.equal(scopeSourceSelection(selected, "alpha"), selected);
  const switched = scopeSourceSelection(selected, "beta");
  assert.deepEqual(switched, { workspaceId: "beta", ids: undefined });
  assert.deepEqual(scopeSourceSelection(switched, "alpha"), { workspaceId: "alpha", ids: undefined });
});

test("retry reuses prior sources only if the picker was left untouched", () => {
  const previous = ["north", "south"];
  assert.deepEqual(sourcesForRetry(undefined, previous), previous);
  assert.deepEqual(sourcesForRetry(["north"], previous), ["north"]);
  assert.deepEqual(sourcesForRetry([], previous), []);
  assert.deepEqual(sourcesForRetry(undefined, undefined), []);
});
