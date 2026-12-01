import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Destination,
  destinationPath,
  destinationTitle,
  LEAVE_UNSAVED_FLOW,
  leaveGuard,
  mayLeave,
  parseDestination,
  promoteDraft,
  railCurrent,
  viewAt,
} from "./destination.ts";

const chats = [{ id: "c1", title: "Lista para la mudanza" }];
const proposalId = "0b5e6f0e-3f1c-4c55-9f0a-1d2e3f4a5b6c";
const apps = [{ id: "a1", title: "Inventario de bodega" }];

test("each Shell path parses to one destination", () => {
  assert.deepEqual(parseDestination("/shell", ""), { kind: "new-chat", appBrief: false });
  assert.deepEqual(parseDestination("/shell", "?createApp=1"), { kind: "new-chat", appBrief: true });
  assert.deepEqual(parseDestination("/shell/chats/c1", ""), { kind: "chat", chatId: "c1" });
  assert.deepEqual(parseDestination("/shell/agents", ""), { kind: "agents" });
  assert.deepEqual(parseDestination("/shell/apps", ""), { kind: "apps" });
  assert.deepEqual(parseDestination("/shell/apps/a1", ""), { kind: "app", appId: "a1" });
  assert.deepEqual(parseDestination("/shell/flows", ""), { kind: "flows" });
  assert.deepEqual(parseDestination("/shell/flows/f1", ""), { kind: "flow", flowId: "f1" });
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
    { kind: "flows" },
    { kind: "flows", proposalId },
    { kind: "flow", flowId: "f1" },
  ];
  for (const destination of all) {
    const [pathname = "", search = ""] = destinationPath(destination).split(/(?=\?)/);
    assert.deepEqual(parseDestination(pathname, search), destination);
  }
});

test("a proposal's address keeps its id, and a malformed id is the flow list", () => {
  assert.equal(destinationPath({ kind: "flows", proposalId }), `/shell/flows?proposal=${proposalId}`);
  assert.deepEqual(parseDestination("/shell/flows", `?proposal=${proposalId}`), { kind: "flows", proposalId });
  assert.deepEqual(parseDestination("/shell/flows", "?proposal=p1"), { kind: "flows" });
  // Control: a flow's own address is unchanged.
  assert.equal(destinationPath({ kind: "flow", flowId: "f1" }), "/shell/flows/f1");
  assert.deepEqual(parseDestination("/shell/flows/f1", ""), { kind: "flow", flowId: "f1" });
});

test("the bar names the destination", () => {
  const title = (destination: Destination) => destinationTitle(destination, chats, apps);
  assert.equal(title({ kind: "chat", chatId: "c1" }), "Lista para la mudanza");
  assert.equal(title({ kind: "chat", chatId: "c9" }), "Chat", "a chat missing from the list");
  assert.equal(title({ kind: "app", appId: "a1" }), "Inventario de bodega");
  assert.equal(destinationTitle({ kind: "app", appId: "a1" }, chats, undefined), "App", "the app list still loading");
  const opened = { id: "a1", title: "Bodega central" };
  assert.equal(
    destinationTitle({ kind: "app", appId: "a1" }, chats, undefined, opened),
    "Bodega central",
    "a direct link names the app once it loads, while the list is still loading or failed",
  );
  assert.equal(destinationTitle({ kind: "app", appId: "a1" }, chats, apps, opened), "Bodega central");
  assert.equal(
    destinationTitle({ kind: "app", appId: "a2" }, chats, undefined, opened),
    "App",
    "another app's title never names this one",
  );
  assert.equal(title({ kind: "apps" }), "Apps");
  assert.equal(title({ kind: "agents" }), "Agentes");
  assert.equal(title({ kind: "flows" }), "Flujos");
  assert.equal(title({ kind: "flow", flowId: "f1" }), "Flujos");
  assert.equal(title({ kind: "new-chat", appBrief: true }), "Nuevo chat");
});

test("exactly one place in the rail is current, or none for a new chat", () => {
  assert.deepEqual(railCurrent({ kind: "chat", chatId: "c1" }), { row: "c1", appList: false });
  assert.deepEqual(railCurrent({ kind: "app", appId: "a1" }), { row: "a1", appList: false });
  assert.deepEqual(railCurrent({ kind: "agents" }), { row: "agents", appList: false });
  assert.deepEqual(railCurrent({ kind: "flows" }), { row: "flows", appList: false });
  assert.deepEqual(railCurrent({ kind: "flow", flowId: "f1" }), { row: "flows", appList: false });
  assert.deepEqual(railCurrent({ kind: "apps" }), { row: undefined, appList: true });
  assert.deepEqual(railCurrent({ kind: "new-chat", appBrief: false }), { row: undefined, appList: false });
});

test("a chat keeps its id as the thread key, and each navigation to a draft gets its own", () => {
  assert.equal(viewAt("/shell/chats/c1", "", 4).thread, "c1");
  assert.notEqual(viewAt("/shell", "", 4).thread, viewAt("/shell", "", 5).thread);
});

test("a draft becomes its created chat in the same thread, only while it is still the view", () => {
  const draft = viewAt("/shell", "", 3);
  assert.deepEqual(promoteDraft(draft, draft.thread, "c7"), {
    destination: { kind: "chat", chatId: "c7" },
    thread: draft.thread,
  });
  assert.equal(promoteDraft(viewAt("/shell/apps", "", 4), draft.thread, "c7"), null, "the person opened Apps");
  assert.equal(promoteDraft(viewAt("/shell/chats/c1", "", 4), draft.thread, "c7"), null, "the person opened a chat");
  assert.equal(promoteDraft(viewAt("/shell", "", 4), draft.thread, "c7"), null, "the person opened another new chat");
});

test("the Shell leaves an unsaved flow only when the person confirms", () => {
  const asked: string[] = [];
  const answer = (value: boolean) => (message: string) => {
    asked.push(message);
    return value;
  };
  assert.equal(mayLeave(false, answer(false)), true);
  assert.deepEqual(asked, [], "a saved flow asks nothing");
  assert.equal(mayLeave(true, answer(false)), false);
  assert.equal(mayLeave(true, answer(true)), true);
  assert.deepEqual(asked, [LEAVE_UNSAVED_FLOW, LEAVE_UNSAVED_FLOW]);
});

/** A browser history: `go` moves and queues the popstate that the browser fires later. */
function fakeHistory(url: string) {
  const entries: { state: unknown; url: string }[] = [{ state: null, url }];
  let at = 0;
  const pops: unknown[] = [];
  return {
    entries,
    pops,
    get at() {
      return at;
    },
    get state() {
      return entries[at]?.state;
    },
    get length() {
      return entries.length;
    },
    url: () => entries[at]?.url ?? "",
    /** A full page load, such as a plain link: a new entry with no state, in a new document. */
    load(next: string) {
      entries.splice(at + 1);
      entries.push({ state: null, url: next });
      at += 1;
    },
    pushState(state: unknown, _unused: string, next: string) {
      entries.splice(at + 1);
      entries.push({ state, url: next });
      at += 1;
    },
    replaceState(state: unknown, _unused: string, next?: string) {
      entries[at] = { state, url: next ?? entries[at]?.url ?? "" };
    },
    go(delta: number) {
      at += delta;
      pops.push(entries[at]?.state);
    },
  };
}

test("after a full page load, Forward then Cancelar returns to the entry it left", () => {
  const history = fakeHistory("/shell");
  leaveGuard(history, () => false, history.url).push("/shell/flows/old");
  // An app's name is a plain link, so the Shell starts again at the end of the history.
  history.load("/shell/apps/a");
  let answer = true;
  const guard = leaveGuard(history, () => answer, history.url);
  guard.push("/shell/flows/new");
  history.go(-2);
  assert.equal(guard.popped(history.pops.shift()), true);
  assert.equal(history.url(), "/shell/flows/old");
  guard.mark(true);
  answer = false;

  history.go(1);
  while (history.pops.length) assert.equal(guard.popped(history.pops.shift()), false);
  assert.equal(history.url(), "/shell/flows/old", "Cancelar lands on the flow the canvas shows");
  assert.equal(history.entries.length, 4, "the forward entries stay");
  // Control: one step Back, then Cancelar, comes back too.
  history.go(-1);
  while (history.pops.length) assert.equal(guard.popped(history.pops.shift()), false);
  assert.equal(history.url(), "/shell/flows/old");
});

test("staying after a step to an entry the Shell did not number never lands elsewhere", () => {
  const history = fakeHistory("/shell");
  let shown = "/shell";
  const guard = leaveGuard(
    history,
    () => false,
    () => shown,
  );
  // Only a fragment typed in the address bar adds an unnumbered entry to the Shell's document.
  history.pushState(null, "", "/shell#x");
  guard.popped(null);
  shown = "/shell/flows/f1";
  guard.push(shown);
  guard.mark(true);
  for (const delta of [-2, -1]) {
    history.go(delta);
    while (history.pops.length) assert.equal(guard.popped(history.pops.shift()), false);
    assert.equal(history.url(), shown, `${delta}, then Cancelar`);
  }
});

test("Back or Forward then Cancelar on an unsaved flow returns to it and keeps the forward entries", () => {
  const history = fakeHistory("/shell/flows");
  let answer = false;
  const asked: string[] = [];
  const guard = leaveGuard(
    history,
    (message) => {
      asked.push(message);
      return answer;
    },
    history.url,
  );
  const shown: boolean[] = [];
  /** The browser fires each queued popstate, and the Shell shows the location when the guard lets it. */
  const settle = () => {
    while (history.pops.length) shown.push(guard.popped(history.pops.shift()));
  };
  guard.push("/shell/flows/f1");
  guard.push("/shell/chats/c1");
  history.go(-1);
  settle();
  assert.deepEqual(shown, [true], "a saved flow's Back just moves");
  guard.mark(true);

  history.go(-1);
  settle();
  assert.equal(history.url(), "/shell/flows/f1", "Back, then Cancelar, stays on the flow");
  assert.equal(history.entries.length, 3, "the chat is still forward");
  history.go(1);
  settle();
  assert.equal(history.url(), "/shell/flows/f1", "Forward, then Cancelar, stays too");
  assert.equal(history.entries.length, 3);
  assert.deepEqual(shown, [true, false, false, false, false], "the undo's own popstate shows nothing");
  assert.equal(asked.length, 2, "each move asked once");

  // Control: confirming leaves, and Forward reaches the chat that Cancelar kept.
  answer = true;
  history.go(1);
  settle();
  assert.equal(history.url(), "/shell/chats/c1");
  assert.deepEqual(shown.at(-1), true);
});

test("a history entry the Shell did not number asks too, and staying puts the shown address back", () => {
  const history = fakeHistory("/shell");
  let shown = "/shell";
  const guard = leaveGuard(
    history,
    () => false,
    () => shown,
  );
  guard.push("/shell/flows/f1");
  shown = "/shell/flows/f1";
  guard.mark(true);
  // Other code wrote the first entry without the Shell's number.
  history.entries[0] = { state: null, url: "/shell" };
  history.go(-1);
  assert.equal(guard.popped(history.pops.shift()), false);
  assert.equal(history.url(), "/shell/flows/f1");
});

test("a replaced entry keeps its index, and staying after Back shows the address that replaced it", () => {
  const history = fakeHistory("/shell");
  let shown = "/shell";
  const guard = leaveGuard(
    history,
    () => false,
    () => shown,
  );
  shown = `/shell/flows?proposal=${proposalId}`;
  guard.push(shown);
  shown = "/shell/flows/f1";
  guard.replace(shown);
  assert.deepEqual(history.state, { index: 1 });
  assert.equal(history.url(), "/shell/flows/f1");
  assert.equal(history.entries.length, 2);
  guard.mark(true);
  // Other code wrote the first entry without the Shell's number, so staying puts the shown address back.
  history.entries[0] = { state: null, url: "/shell" };
  history.go(-1);
  assert.equal(guard.popped(history.pops.shift()), false);
  assert.equal(history.url(), "/shell/flows/f1", "the flow, not the proposal it replaced");
});

test("staying on an unsaved proposal puts the proposal back, not the flow list", () => {
  const history = fakeHistory("/shell/chats/c1");
  let shown: Destination = { kind: "chat", chatId: "c1" };
  const guard = leaveGuard(
    history,
    () => false,
    () => destinationPath(shown),
  );
  shown = { kind: "flows", proposalId };
  guard.push(destinationPath(shown));
  guard.mark(true);
  // Other code wrote the chat's entry without the Shell's number, so staying pushes the shown destination's address.
  history.entries[0] = { state: null, url: "/shell/chats/c1" };
  history.go(-1);
  assert.equal(guard.popped(history.pops.shift()), false);
  assert.equal(history.url(), `/shell/flows?proposal=${proposalId}`);
  const [pathname = "", search = ""] = history.url().split(/(?=\?)/);
  assert.deepEqual(parseDestination(pathname, search), shown, "the panel still has the proposal to show");
});

test("signing out of an unsaved flow asks before the request, and the reload after it does not ask again", async () => {
  let answer = false;
  const asked: string[] = [];
  const guard = leaveGuard(
    fakeHistory("/shell/flows/f1"),
    (message) => {
      asked.push(message);
      return answer;
    },
    () => "/shell/flows/f1",
  );
  guard.mark(true);
  let requests = 0;
  const logout = (ok: boolean) => async () => {
    requests += 1;
    return ok;
  };

  assert.equal(await guard.signOut(logout(true)), "stayed");
  assert.equal(requests, 0, "Cancelar sends no sign-out, so Guardar still works");
  assert.equal(guard.warnsOnUnload(), true);

  answer = true;
  assert.equal(await guard.signOut(logout(false)), "failed");
  assert.equal(guard.warnsOnUnload(), true, "a failed sign-out keeps the guard");

  assert.equal(await guard.signOut(logout(true)), "signed-out");
  assert.equal(requests, 2);
  assert.equal(guard.warnsOnUnload(), false, "the redirect does not ask a second time");
  assert.equal(asked.length, 3);
  // Control: a saved flow signs out without asking.
  const saved = leaveGuard(
    fakeHistory("/shell"),
    () => assert.fail("asked"),
    () => "/shell",
  );
  assert.equal(await saved.signOut(logout(true)), "signed-out");
});
