import assert from "node:assert/strict";
import { test } from "node:test";
import { type Destination, destinationPath, destinationTitle, parseDestination, railCurrent } from "./destination.ts";

const chats = [{ id: "c1", title: "Lista para la mudanza" }];
const apps = [{ id: "a1", title: "Inventario de bodega" }];

test("each Shell path parses to one destination", () => {
  assert.deepEqual(parseDestination("/shell", ""), { kind: "new-chat", appBrief: false });
  assert.deepEqual(parseDestination("/shell", "?createApp=1"), { kind: "new-chat", appBrief: true });
  assert.deepEqual(parseDestination("/shell/chats/c1", ""), { kind: "chat", chatId: "c1" });
  assert.deepEqual(parseDestination("/shell/agents", ""), { kind: "agents" });
  assert.deepEqual(parseDestination("/shell/apps", ""), { kind: "apps" });
  assert.deepEqual(parseDestination("/shell/apps/a1", ""), { kind: "app", appId: "a1" });
});

test("a path the Shell does not know is a new chat", () => {
  assert.deepEqual(parseDestination("/shell/chats/c1/extra", ""), { kind: "new-chat", appBrief: false });
  assert.deepEqual(parseDestination("/shell/chats/", ""), { kind: "new-chat", appBrief: false });
  assert.deepEqual(parseDestination("/shell", "?createApp=1&x=2"), { kind: "new-chat", appBrief: false });
});

test("a destination's path parses back to it", () => {
  const all: Destination[] = [
    { kind: "new-chat", appBrief: false },
    { kind: "new-chat", appBrief: true },
    { kind: "chat", chatId: "c1" },
    { kind: "agents" },
    { kind: "apps" },
    { kind: "app", appId: "a1" },
  ];
  for (const destination of all) {
    const [pathname = "", search = ""] = destinationPath(destination).split(/(?=\?)/);
    assert.deepEqual(parseDestination(pathname, search), destination);
  }
});

test("the bar names the destination", () => {
  const title = (destination: Destination) => destinationTitle(destination, chats, apps);
  assert.equal(title({ kind: "chat", chatId: "c1" }), "Lista para la mudanza");
  assert.equal(title({ kind: "chat", chatId: "c9" }), "Chat", "a chat missing from the list");
  assert.equal(title({ kind: "app", appId: "a1" }), "Inventario de bodega");
  assert.equal(destinationTitle({ kind: "app", appId: "a1" }, chats, undefined), "App", "the app list still loading");
  assert.equal(title({ kind: "apps" }), "Apps");
  assert.equal(title({ kind: "agents" }), "Agentes");
  assert.equal(title({ kind: "new-chat", appBrief: true }), "Nuevo chat");
});

test("exactly one place in the rail is current, or none for a new chat", () => {
  assert.deepEqual(railCurrent({ kind: "chat", chatId: "c1" }), { row: "c1", appList: false });
  assert.deepEqual(railCurrent({ kind: "app", appId: "a1" }), { row: "a1", appList: false });
  assert.deepEqual(railCurrent({ kind: "agents" }), { row: "agents", appList: false });
  assert.deepEqual(railCurrent({ kind: "apps" }), { row: undefined, appList: true });
  assert.deepEqual(railCurrent({ kind: "new-chat", appBrief: false }), { row: undefined, appList: false });
});
