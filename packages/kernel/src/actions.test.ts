import assert from "node:assert/strict";
import { test } from "node:test";
import type { ActionState } from "@ag-os/protocol";
import { transition } from "./actions.ts";

test("the action reducer accepts only the specified transitions", () => {
  const states: ActionState[] = ["proposed", "approved", "denied", "applying", "applied", "failed", "unknown"];
  const allowed = new Set([
    "null:proposed",
    "proposed:approved",
    "proposed:denied",
    "approved:applying",
    "approved:denied",
    "applying:applied",
    "applying:failed",
    "applying:unknown",
    "unknown:approved",
    "unknown:denied",
  ]);
  for (const from of [null, ...states]) {
    for (const to of states) {
      const edge = `${from}:${to}`;
      if (allowed.has(edge)) assert.equal(transition(from, to), to, edge);
      else assert.throws(() => transition(from, to), { message: "Transición de acción no permitida." }, edge);
    }
  }
});
