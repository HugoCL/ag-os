import assert from "node:assert/strict";
import { test } from "node:test";
import type { FlowInfo } from "../../protocol/src/store-api.ts";
import { LEAVE_UNSAVED_FLOW, mayLeave } from "./destination.ts";
import {
  afterSave,
  constantField,
  delayDraft,
  delayField,
  exclusive,
  leaveDone,
  nextPoll,
  PROPOSED_NAME,
  parseRunInput,
  proposalEdited,
  proposalToConfirm,
  runTarget,
  switchWatch,
  unsaved,
  watchListField,
} from "./flow-editing.ts";
import {
  addNode,
  type Canvas,
  discardDrafts,
  disconnect,
  draftOf,
  emptySpec,
  type FlowNode,
  type FlowSpec,
  invalidDrafts,
  layout,
  removeNode,
  renameNode,
  replaceNode,
  setDraft,
  setTrigger,
  shiftDrafts,
} from "./flow-model.ts";

const appId = "0b6c3c55-6b8e-4f6e-9c56-8d1e6bd7e6a1";
const fresh = (): Canvas => {
  const spec = emptySpec();
  return { spec, positions: layout(spec) };
};
/** A manual trigger, then a step that calls an App with two constants, then a delay. */
function invoking() {
  let canvas = addNode(fresh(), "app.invoke", "inicio").canvas;
  canvas = replaceNode(canvas, {
    id: "app",
    kind: "app.invoke",
    appId,
    method: "add",
    arguments: [{ constant: { a: 1 } }, { constant: "b" }],
  });
  return addNode(canvas, "delay", "app").canvas;
}
type ChangeTrigger = Extract<FlowNode, { kind: "trigger.change" }>;
const broken = { type: "json" as const, text: '{"a":', error: "Escribe JSON válido." };

test("an invalid draft stays on its node, blocks saving, and keeps the spec's value until it is fixed", () => {
  const canvas = setDraft(invoking(), "app", "arguments.0", broken);
  assert.deepEqual(canvas.spec, invoking().spec, "the spec keeps the last valid value");
  assert.deepEqual(draftOf(canvas, "app", "arguments.0"), broken);
  assert.deepEqual([...invalidDrafts(canvas)], [["app", "Corrige o descarta el valor no válido de este paso."]]);
  const saved = JSON.stringify(canvas.spec);
  assert.equal(unsaved(canvas, saved), true, "an invalid draft is a change that is not saved");
  // The field shows the draft, not the old value, when the sheet opens again.
  assert.deepEqual(constantField(draftOf(canvas, "app", "arguments.0"), undefined, { a: 1 }), {
    type: "json",
    text: '{"a":',
  });
  // Fixed: the draft goes, and nothing blocks the save.
  const fixed = setDraft(canvas, "app", "arguments.0", undefined);
  assert.equal(invalidDrafts(fixed).size, 0);
  assert.equal(unsaved(fixed, saved), false);
  // Discarded: every invalid draft goes, and the field shows the spec's value.
  const discarded = discardDrafts(setDraft(canvas, "espera", "minutes", { text: "", error: "x" }));
  assert.equal(invalidDrafts(discarded).size, 0);
  assert.deepEqual(constantField(draftOf(discarded, "app", "arguments.0"), undefined, { a: 1 }), {
    type: "json",
    text: '{"a":1}',
  });
});

test("an invalid draft follows its node through a rename, a removal, and a removed argument before it", () => {
  const canvas = setDraft(setDraft(invoking(), "app", "arguments.1", broken), "espera", "minutes", {
    text: "",
    error: "Escribe un número entero de 1 a 43 200.",
  });
  const renamed = renameNode(canvas, "app", "lista");
  assert.deepEqual(draftOf(renamed, "lista", "arguments.1"), broken);
  assert.equal(draftOf(renamed, "app", "arguments.1"), undefined);
  assert.deepEqual([...invalidDrafts(renamed).keys()].sort(), ["espera", "lista"]);
  const removed = removeNode(canvas, "espera");
  assert.deepEqual([...invalidDrafts(removed).keys()], ["app"], "a removed node takes its drafts along");
  // Removing the first argument moves the draft of the second one to its new place.
  const shifted = shiftDrafts(canvas, "app", "arguments", 0);
  assert.deepEqual(draftOf(shifted, "app", "arguments.0"), broken);
  assert.equal(draftOf(shifted, "app", "arguments.1"), undefined);
  // Removing the argument that has the draft drops it.
  assert.equal(draftOf(shiftDrafts(canvas, "app", "arguments", 1), "app", "arguments.0"), undefined);
  // A trigger swap keeps the drafts of the other nodes.
  assert.deepEqual(draftOf(setTrigger(canvas, "trigger.schedule"), "app", "arguments.1"), broken);
});

test("a constant field shows its valid text only while it still means the value", () => {
  assert.deepEqual(constantField(undefined, { type: "number", text: "1.50" }, 1.5), { type: "number", text: "1.50" });
  // The list shifted under the field: the valid text is of another value, so the field shows the value.
  assert.deepEqual(constantField(undefined, { type: "number", text: "1.50" }, "otro"), { type: "text", text: "otro" });
});

test("a delay field is a whole number of minutes from 1 to 43 200, and an empty one is invalid", () => {
  assert.deepEqual(delayDraft("15"), { minutes: 15 });
  for (const text of ["", " ", "1.5", "0", "43201", "abc"]) {
    assert.deepEqual(delayDraft(text), { error: "Escribe un número entero de 1 a 43 200." }, text);
  }
  assert.equal(delayField({ text: "", error: "x" }, undefined, 5), "");
  assert.equal(delayField(undefined, "05", 5), "05");
  assert.equal(delayField(undefined, "05", 7), "7");
});

test("a save keeps the edits made while it was pending, and stays unsaved", () => {
  const before = invoking();
  const sent = JSON.stringify(before.spec);
  const returned: FlowSpec = JSON.parse(sent);
  const quiet = afterSave(sent, before, returned);
  assert.equal(quiet.spec, returned, "nothing changed meanwhile: the saved spec is adopted");
  assert.equal(unsaved(quiet, JSON.stringify(returned)), false);
  const edited = replaceNode(before, { id: "espera", kind: "delay", minutes: 9 });
  const kept = afterSave(sent, edited, returned);
  assert.deepEqual(kept.spec, edited.spec, "the newer edit is kept");
  assert.equal(unsaved(kept, JSON.stringify(returned)), true);
});

test("a run's poll backs off on a transient failure and stops on a closed run or a refusal", () => {
  assert.deepEqual(nextPoll({ ok: true, state: "waiting" }, 3), { delay: 4_000, failures: 0 });
  assert.equal(nextPoll({ ok: true, state: "done" }, 0), undefined);
  assert.equal(nextPoll({ ok: true, state: "failed" }, 0), undefined);
  const delays: number[] = [];
  let failures = 0;
  for (let i = 0; i < 7; i++) {
    const next = nextPoll({ ok: false, status: i % 2 ? 0 : 503 }, failures);
    assert.ok(next);
    delays.push(next.delay);
    failures = next.failures;
  }
  assert.deepEqual(delays, [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
  for (const status of [401, 403, 404]) assert.equal(nextPoll({ ok: false, status }, 0), undefined, String(status));
});

test("Ejecutar runs the enabled version's trigger, never the draft's", () => {
  const manual = emptySpec();
  const scheduled: FlowSpec = { ...manual, nodes: [{ id: "inicio", kind: "trigger.schedule", cron: "0 9 * * *" }] };
  const flow = { id: "f", name: "F", workspaceId: "w" as FlowInfo["workspaceId"], enabled: true, version: 1 };
  // The enabled version 1 is manual and version 2 is a schedule: Ejecutar runs version 1.
  assert.deepEqual(runTarget({ flow, version: 2, latest: 2, spec: scheduled }, manual), {
    version: 1,
    manual: true,
    enabled: true,
  });
  // The enabled version is the latest: its saved spec decides, whatever the canvas holds.
  assert.deepEqual(runTarget({ flow: { ...flow, version: 2 }, version: 2, latest: 2, spec: scheduled }, undefined), {
    version: 2,
    manual: false,
    enabled: true,
  });
  // An older enabled version that is not loaded yet decides nothing.
  assert.equal(runTarget({ flow, version: 2, latest: 2, spec: manual }, undefined), undefined);
  // An inactive flow would run its latest saved version once activated.
  assert.deepEqual(runTarget({ flow: { ...flow, enabled: false }, version: 2, latest: 2, spec: manual }, undefined), {
    version: 2,
    manual: true,
    enabled: false,
  });
});

test("a manual run's input is optional JSON, null when empty", () => {
  assert.deepEqual(parseRunInput(""), { ok: true, value: null });
  assert.deepEqual(parseRunInput("  \n"), { ok: true, value: null });
  assert.deepEqual(parseRunInput('{"n": 3}'), { ok: true, value: { n: 3 } });
  assert.deepEqual(parseRunInput("{"), { ok: false, error: "Escribe JSON válido o deja la entrada vacía." });
});

test("an exclusive action ignores a second call while the first is pending", async () => {
  const pending = { current: false };
  let calls = 0;
  const gate = Promise.withResolvers<void>();
  const action = async () => {
    calls++;
    await gate.promise;
  };
  const first = exclusive(pending, action);
  const second = exclusive(pending, action);
  assert.equal(calls, 1);
  gate.resolve();
  await Promise.all([first, second]);
  await exclusive(pending, action);
  assert.equal(calls, 2, "the action runs again once the first one ended");
});

test("switching what a change trigger watches gives its list field a new identity and text", () => {
  const apps = [{ id: appId, name: "Lista" }];
  const kv: ChangeTrigger = {
    id: "cambio",
    kind: "trigger.change",
    watch: { kind: "kv", resourceId: "r", keys: ["a", "b"] },
  };
  const sqlite = switchWatch(kv, "sqlite", apps);
  assert.deepEqual(sqlite.watch, { kind: "sqlite", appId, tables: ["items"] });
  const back = switchWatch(sqlite, "kv", apps);
  assert.deepEqual(back.watch, { kind: "kv", resourceId: "", keys: ["items"] });
  const [first, second, third] = [watchListField(kv.watch), watchListField(sqlite.watch), watchListField(back.watch)];
  assert.deepEqual(first, { key: "kv", label: "Claves", text: "a, b" });
  assert.deepEqual(second, { key: "sqlite", label: "Tablas", text: "items" });
  assert.deepEqual(third, { key: "kv", label: "Claves", text: "items" });
  assert.notEqual(first.key, second.key, "kv to sqlite remounts the field");
  assert.notEqual(second.key, third.key, "sqlite to kv remounts the field");
});

test("a case's draft follows its case when a cut edge or a removed step drops an earlier case", () => {
  let canvas = addNode(fresh(), "branch", "inicio").canvas;
  canvas = addNode(canvas, "delay", "bifurcacion").canvas;
  canvas = addNode(canvas, "approval", "bifurcacion").canvas;
  const read = { source: "input", pointer: "" } as const;
  canvas = replaceNode(canvas, {
    id: "bifurcacion",
    kind: "branch",
    cases: [
      { read, compare: "equals", value: 1, to: "espera" },
      { read, compare: "equals", value: 2, to: "aprobacion" },
    ],
  });
  canvas = setDraft(canvas, "bifurcacion", "cases.1.value", broken);
  for (const next of [disconnect(canvas, "bifurcacion", "espera"), removeNode(canvas, "espera")]) {
    assert.deepEqual(draftOf(next, "bifurcacion", "cases.0.value"), broken);
    assert.equal(draftOf(next, "bifurcacion", "cases.1.value"), undefined);
  }
  // Cutting the edge of the case that has the draft drops the draft with the case.
  const cut = disconnect(canvas, "bifurcacion", "aprobacion");
  assert.equal(invalidDrafts(cut).size, 0);
});

test("Confirmar refuses a proposal whose field holds an invalid draft, as Guardar does", () => {
  const canvas = setDraft(invoking(), "app", "arguments.0", broken);
  assert.deepEqual(proposalToConfirm("Correo", canvas), { blocked: "drafts" }, "the draft would be lost");
  assert.deepEqual(proposalToConfirm("  ", invoking()), { blocked: "name" });
  // Control: the same proposal without the draft sends its trimmed name and its spec.
  assert.deepEqual(proposalToConfirm(" Correo ", invoking()), { name: "Correo", spec: invoking().spec });
  assert.deepEqual(proposalToConfirm("Correo", setDraft(canvas, "app", "arguments.0", undefined)), {
    name: "Correo",
    spec: invoking().spec,
  });
});

test("the guard asks before leaving a proposal whose name or spec changed, and Confirmar and Descartar never ask", () => {
  const proposed = JSON.stringify(invoking().spec);
  const asked: string[] = [];
  const stay = (message: string) => {
    asked.push(message);
    return false;
  };
  assert.equal(proposalEdited(invoking(), proposed, PROPOSED_NAME), false);
  assert.equal(mayLeave(proposalEdited(invoking(), proposed, PROPOSED_NAME), stay), true, "control: nothing to lose");
  assert.deepEqual(asked, []);
  for (const [label, canvas, name] of [
    ["a new name", invoking(), "Correo"],
    ["a new step", addNode(invoking(), "approval", "app").canvas, PROPOSED_NAME],
    ["an invalid draft", setDraft(invoking(), "app", "arguments.0", broken), PROPOSED_NAME],
  ] as const) {
    assert.equal(proposalEdited(canvas, proposed, name), true, label);
    assert.equal(mayLeave(proposalEdited(canvas, proposed, name), stay), false, label);
  }
  assert.deepEqual(asked, [LEAVE_UNSAVED_FLOW, LEAVE_UNSAVED_FLOW, LEAVE_UNSAVED_FLOW]);
  // Confirmar and Descartar end the proposal: the mark clears before the Shell navigates, so the guard lets it go.
  let unsavedNow = true;
  let left = false;
  leaveDone(
    (value) => {
      unsavedNow = value;
    },
    () => {
      left = mayLeave(unsavedNow, stay);
    },
  );
  assert.equal(left, true);
  assert.equal(asked.length, 3, "the explicit exit asked nothing");
});

test("Confirmar and Descartar share one in-flight guard, so a second click does nothing until the first answers", async () => {
  const pending = { current: false };
  const sent: string[] = [];
  const gate = Promise.withResolvers<void>();
  const request = (what: string) => async () => {
    sent.push(what);
    await gate.promise;
  };
  const confirm = exclusive(pending, request("confirm"));
  await exclusive(pending, request("confirm with another spec"));
  await exclusive(pending, request("cancel"));
  assert.deepEqual(sent, ["confirm"]);
  gate.resolve();
  await confirm;
  await exclusive(pending, request("cancel"));
  assert.deepEqual(sent, ["confirm", "cancel"], "control: the next action runs once the first answered");
});
