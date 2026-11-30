import assert from "node:assert/strict";
import { test } from "node:test";
import { markCurrent, railDismissed, railFocus, railSections } from "./rail.ts";

const chats = [
  { id: "c1", title: "Lista para la mudanza", href: "/shell/chats/c1" },
  { id: "c2", title: "Ideas para el informe", href: "/shell/chats/c2" },
];
const apps = [{ id: "a1", title: "Inventario de bodega", href: "/shell/apps/a1" }];
const currentRows = (current: string | undefined) =>
  railSections({ chat: chats, app: apps }, current).flatMap(({ rows = [] }) =>
    rows.filter((row) => row.current).map((row) => row.id),
  );

test("the rail marks exactly the row on screen", () => {
  assert.deepEqual(currentRows("c2"), ["c2"]);
  assert.deepEqual(currentRows("a1"), ["a1"]);
  assert.deepEqual(currentRows(undefined), [], "a new chat marks no row");
  assert.deepEqual(currentRows("c9"), [], "a chat missing from the list marks no row");
  const views = [{ id: "agents", title: "Agentes", href: "/shell/agents" }];
  assert.deepEqual(
    markCurrent(views, "agents").map(({ current }) => current),
    [true],
    "a view is current too",
  );
  assert.deepEqual(
    markCurrent(views, "c1").map(({ current }) => current),
    [false],
  );
});

test("the rail lists chats, then apps, in the order given", () => {
  const sections = railSections({ chat: chats, app: apps }, "c1");
  assert.deepEqual(
    sections.map(({ label, rows }) => [label, rows?.map(({ title }) => title)]),
    [
      ["Chats", ["Lista para la mudanza", "Ideas para el informe"]],
      ["Apps", ["Inventario de bodega"]],
    ],
  );
});

test("an empty list says so, and a list still loading says nothing", () => {
  const [chatSection, appSection] = railSections({ chat: [], app: undefined }, undefined);
  assert.deepEqual(chatSection?.rows, []);
  assert.equal(chatSection?.empty, "Aún no tienes chats.");
  assert.equal(appSection?.rows, undefined);
  assert.equal(railSections({ chat: [], app: [] }, undefined)[1]?.empty, "Aún no tienes apps.");
});

test("the narrow toggle moves focus into the rail on open and back to the toggle on close", () => {
  const narrow = (open: boolean) => ({ narrow: true, open });
  assert.equal(railFocus(narrow(false), narrow(true), false), "rail");
  assert.equal(railFocus(narrow(true), narrow(false), true), "toggle");
  assert.equal(railFocus(narrow(true), narrow(true), true), null, "no move while it stays open");
  assert.equal(railFocus(narrow(false), narrow(false), false), null);
  assert.equal(
    railFocus(narrow(true), { narrow: false, open: false }, true),
    null,
    "widening past 720px closes it without moving focus",
  );
});

test("narrowing the window moves focus out of the rail it hides, to the toggle", () => {
  const wide = { narrow: false, open: false };
  assert.equal(railFocus(wide, { narrow: true, open: false }, true), "toggle");
  assert.equal(railFocus(wide, { narrow: true, open: false }, false), null, "focus elsewhere stays put");
  assert.equal(railFocus(wide, wide, true), null, "no move while wide");
});

test("Escape and a press outside close the narrow rail", () => {
  const key = (key: string, handled = false, inDialog = false) =>
    railDismissed({ type: "keydown", key, handled, inDialog });
  assert.equal(key("Escape"), true);
  assert.equal(key("Tab"), false);
  assert.equal(key("Escape", true), false, "an open Select list in the rail takes Escape first");
  assert.equal(key("Escape", false, true), false, "a dialog opened from the rail closes alone");
  const press = (inside: boolean, inDialog = false) => railDismissed({ type: "press", inside, inDialog });
  assert.equal(press(false), true);
  assert.equal(press(true), false);
  assert.equal(press(false, true), false, "a press inside a dialog over the rail keeps it");
});
