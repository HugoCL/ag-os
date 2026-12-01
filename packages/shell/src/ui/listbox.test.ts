import assert from "node:assert/strict";
import { test } from "node:test";
import { closedListbox, type ListboxOption, type ListboxState, listboxKey, openListbox, placeList } from "./listbox.ts";

const workspaces: ListboxOption[] = [
  { label: "Personal" },
  { label: "Operaciones" },
  { label: "Finanzas" },
  { label: "Legal", disabled: true },
];

/** Presses keys in order on a Select whose value is `selected`, returning what each press did. */
function press(options: ListboxOption[], selected: number, keys: string[], start: ListboxState = closedListbox) {
  let state = start;
  let now = 1_000;
  let value = selected;
  const steps = [];
  for (const key of keys) {
    now += key.length === 1 ? 100 : 1_000;
    const result = listboxKey(options, value, state, key, now);
    state = result.state;
    if (result.choose !== undefined) value = result.choose;
    steps.push({ key, ...result });
  }
  return { state, value, steps };
}

test("arrow, Enter and Space keys open the list on the current value or the first enabled option", () => {
  for (const key of ["ArrowDown", "ArrowUp", "Enter", " "]) {
    const { state, steps } = press(workspaces, 1, [key]);
    assert.deepEqual([state.open, state.active, steps[0]?.handled], [true, 1, true], key);
  }
  const disabledFirst = [{ label: "Legal", disabled: true }, ...workspaces.slice(0, 3)];
  assert.equal(openListbox(disabledFirst, -1).active, 1);
  assert.equal(openListbox(disabledFirst, 0).active, 1);
});

test("arrows wrap and skip disabled options; Home and End go to the enabled ends", () => {
  const { steps } = press(workspaces, 0, [
    "ArrowDown",
    "ArrowDown",
    "ArrowDown",
    "ArrowDown",
    "ArrowUp",
    "End",
    "Home",
  ]);
  assert.deepEqual(
    steps.map(({ state }) => state.active),
    [0, 1, 2, 0, 2, 2, 0],
  );
  assert.ok(steps.every(({ handled }) => handled));
});

test("Enter and Space choose the active option and close; Escape closes without choosing", () => {
  const enter = press(workspaces, 0, ["ArrowDown", "ArrowDown", "Enter"]);
  assert.deepEqual([enter.state.open, enter.value], [false, 1]);
  const space = press(workspaces, 0, ["Enter", "ArrowDown", "ArrowDown", " "]);
  assert.deepEqual([space.state.open, space.value], [false, 2]);
  const dismissed = press(workspaces, 0, ["ArrowDown", "ArrowDown", "Escape"]);
  assert.deepEqual([dismissed.state.open, dismissed.value, dismissed.steps.at(-1)?.handled], [false, 0, true]);
});

test("confirming the value already chosen closes the list and commits nothing", () => {
  for (const keys of [
    ["Enter", "Enter"],
    [" ", " "],
    ["ArrowDown", "ArrowDown", "ArrowUp", "Enter"],
    ["o"],
  ]) {
    const { state, steps } = press(workspaces, 1, keys);
    assert.deepEqual(
      [state.open, steps.map(({ choose }) => choose), steps.at(-1)?.handled],
      [false, keys.map(() => undefined), true],
      keys.join(),
    );
  }
});

test("Tab closes the list and lets focus move on", () => {
  const { state, value, steps } = press(workspaces, 0, ["ArrowDown", "ArrowDown", "Tab"]);
  assert.deepEqual([state.open, value, steps.at(-1)?.handled], [false, 0, false]);
});

test("typing jumps to the matching enabled option, and a disabled one is never chosen", () => {
  const open = press(workspaces, 0, ["ArrowDown", "f"]);
  assert.deepEqual([open.state.open, open.state.active, open.value], [true, 2, 0]);
  const closed = press(workspaces, 0, ["o"]);
  assert.deepEqual([closed.state.open, closed.value], [false, 1]);
  const prefix = press([{ label: "Finanzas" }, { label: "Fiscal" }], 0, ["f", "i", "s"]);
  assert.equal(prefix.value, 1);
  const disabled = press(workspaces, 0, ["l"]);
  assert.deepEqual([disabled.value, disabled.steps[0]?.handled], [0, false]);
  const onlyDisabled = press(workspaces, 0, ["ArrowDown", "l"]);
  assert.equal(onlyDisabled.state.active, 0);
});

test("a pause resets what was typed", () => {
  const options = [{ label: "Ana" }, { label: "Beatriz" }, { label: "Andrés" }];
  let state = closedListbox;
  let result = listboxKey(options, 0, state, "a", 1_000);
  state = result.state;
  result = listboxKey(options, 0, state, "n", 1_100);
  assert.equal(result.state.typed, "an");
  result = listboxKey(options, 0, result.state, "b", 2_000);
  assert.deepEqual([result.state.typed, result.choose], ["b", 1]);
});

test("keys held with Ctrl, Meta or Alt belong to the browser and change nothing", () => {
  for (const state of [closedListbox, openListbox(workspaces, 0)]) {
    for (const key of ["o", "p", "ArrowDown", "Enter", "Escape"]) {
      const result = listboxKey(workspaces, 0, state, key, 5_000, true);
      assert.deepEqual([result.state, result.choose, result.handled], [state, undefined, false], key);
    }
  }
});

test("the list opens below when it fits, above when only that fits, and on the roomier side capped otherwise", () => {
  assert.deepEqual(placeList(200, 300, 50), { side: "down", maxHeight: 200 });
  assert.deepEqual(placeList(200, 300, 400), { side: "down", maxHeight: 200 });
  assert.deepEqual(placeList(200, 100, 250), { side: "up", maxHeight: 200 });
  assert.deepEqual(placeList(400, 120, 250), { side: "up", maxHeight: 250 });
  assert.deepEqual(placeList(400, 250, 120), { side: "down", maxHeight: 250 });
  assert.deepEqual(placeList(400, 150, 150), { side: "down", maxHeight: 150 });
  assert.deepEqual(placeList(400, -20, -30), { side: "down", maxHeight: 0 });
});
