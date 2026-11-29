import assert from "node:assert/strict";
import { test } from "node:test";
import { scopeSourceSelection } from "./source-selection.ts";

test("changing the workspace of a draft clears its source selection", () => {
  const selected = { workspaceId: "alpha", ids: ["inventory"] };
  assert.equal(scopeSourceSelection(selected, "alpha"), selected);
  const switched = scopeSourceSelection(selected, "beta");
  assert.deepEqual(switched, { workspaceId: "beta", ids: [] });
  assert.deepEqual(scopeSourceSelection(switched, "alpha"), { workspaceId: "alpha", ids: [] });
});
