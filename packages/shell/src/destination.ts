/** Where the person is in the Shell, read from the URL. It drives the panel, its bar and the rail's current row. */
export type Destination =
  | { kind: "new-chat"; appBrief: boolean }
  | { kind: "chat"; chatId: string }
  | { kind: "agents" }
  | { kind: "apps" }
  | { kind: "app"; appId: string }
  /** With `proposalId`, a flow the agent proposed in a chat, on the canvas. */
  | { kind: "flows"; proposalId?: string }
  | { kind: "flow"; flowId: string };

const chatPath = /^\/shell\/chats\/([A-Za-z0-9-]+)$/;
const appPath = /^\/shell\/apps\/([A-Za-z0-9-]+)$/;
const flowPath = /^\/shell\/flows\/([A-Za-z0-9-]+)$/;
const proposalSearch = /^\?proposal=([0-9a-f-]{36})$/u;

/** Any other path under /shell is a new chat. */
export function parseDestination(pathname: string, search: string): Destination {
  if (pathname === "/shell/agents") return { kind: "agents" };
  if (pathname === "/shell/apps") return { kind: "apps" };
  if (pathname === "/shell/flows") {
    const proposalId = search.match(proposalSearch)?.[1];
    return proposalId ? { kind: "flows", proposalId } : { kind: "flows" };
  }
  const flowId = pathname.match(flowPath)?.[1];
  if (flowId) return { kind: "flow", flowId };
  const appId = pathname.match(appPath)?.[1];
  if (appId) return { kind: "app", appId };
  const chatId = pathname.match(chatPath)?.[1];
  if (chatId) return { kind: "chat", chatId };
  return { kind: "new-chat", appBrief: search === "?createApp=1" };
}

/** What the panel shows. The thread key outlives a draft's promotion to a saved chat, so the thread stays mounted. */
export type View = { destination: Destination; thread: string };

/** The view after a navigation. A chat's thread is keyed by its id, and a draft's by the navigation that opened it. */
export function viewAt(pathname: string, search: string, navigation: number): View {
  const destination = parseDestination(pathname, search);
  return { destination, thread: destination.kind === "chat" ? destination.chatId : `new-${navigation}` };
}

/**
 * The view once a draft's first message has created its chat: that chat, in the same thread. `null` when the person
 * navigated since the draft opened, because every navigation gives a new thread key and the person keeps their place.
 */
export function promoteDraft(view: View, thread: string, chatId: string): View | null {
  if (view.thread !== thread) return null;
  return { destination: { kind: "chat", chatId }, thread };
}

export function destinationPath(destination: Destination): string {
  switch (destination.kind) {
    case "new-chat":
      return destination.appBrief ? "/shell?createApp=1" : "/shell";
    case "chat":
      return `/shell/chats/${destination.chatId}`;
    case "agents":
      return "/shell/agents";
    case "apps":
      return "/shell/apps";
    case "app":
      return `/shell/apps/${destination.appId}`;
    case "flows":
      return destination.proposalId ? `/shell/flows?proposal=${destination.proposalId}` : "/shell/flows";
    case "flow":
      return `/shell/flows/${destination.flowId}`;
  }
}

export type Named = { id: string; title: string };

/**
 * The bar's title. An open app's own title wins, once the app has loaded it; then its name in the app list. A chat or
 * an app missing from its list, or still loading, gets a generic name.
 */
export function destinationTitle(
  destination: Destination,
  chats: readonly Named[],
  apps: readonly Named[] | undefined,
  openApp?: Named,
): string {
  switch (destination.kind) {
    case "new-chat":
      return "Nuevo chat";
    case "chat":
      return chats.find(({ id }) => id === destination.chatId)?.title ?? "Chat";
    case "agents":
      return "Agentes";
    case "apps":
      return "Apps";
    case "app":
      return (
        (openApp?.id === destination.appId ? openApp.title : undefined) ??
        apps?.find(({ id }) => id === destination.appId)?.title ??
        "App"
      );
    case "flows":
    case "flow":
      return "Flujos";
  }
}

/** The rail's current row, by id, and whether the Apps heading, which links to the app list, is current. */
export function railCurrent(destination: Destination): { row: string | undefined; appList: boolean } {
  switch (destination.kind) {
    case "chat":
      return { row: destination.chatId, appList: false };
    case "app":
      return { row: destination.appId, appList: false };
    case "agents":
      return { row: "agents", appList: false };
    case "flows":
    case "flow":
      return { row: "flows", appList: false };
    case "apps":
      return { row: undefined, appList: true };
    case "new-chat":
      return { row: undefined, appList: false };
  }
}

export const LEAVE_UNSAVED_FLOW = "Este flujo tiene cambios sin guardar. ¿Quieres salir y descartarlos?";

/** Whether the Shell may leave the current view: always, unless a flow has unsaved changes and the person stays. */
export const mayLeave = (unsaved: boolean, ask: (message: string) => boolean) => !unsaved || ask(LEAVE_UNSAVED_FLOW);

/** The part of `window.history` the guard uses. */
export type ShellHistory = {
  readonly state: unknown;
  readonly length: number;
  pushState(state: unknown, unused: string, url: string): void;
  replaceState(state: unknown, unused: string, url?: string): void;
  go(delta: number): void;
};

const indexOf = (state: unknown) =>
  typeof state === "object" && state !== null && "index" in state && typeof state.index === "number"
    ? state.index
    : undefined;

/**
 * The Shell's guard for a flow with unsaved changes. Each entry the Shell pushes carries its index, so Cancelar on
 * Back or Forward returns to the entry it left with `go` and the forward entries stay. Staying on an entry with no
 * index pushes `shownPath`, the address of the destination the Shell shows. A sign-out asks before its request; once
 * the session is gone nothing can be saved, so the reload after it does not ask again.
 */
export function leaveGuard(history: ShellHistory, ask: (message: string) => boolean, shownPath: () => string) {
  // A load with no state, such as a plain link, adds the last entry. A reload or a traversal keeps the entry's index.
  let shown = indexOf(history.state) ?? history.length - 1;
  if (indexOf(history.state) === undefined) history.replaceState({ index: shown }, "");
  let unsaved = false;
  let signedOut = false;
  let undoing = false;
  const mayLeaveNow = () => signedOut || mayLeave(unsaved, ask);
  const push = (url: string) => {
    shown += 1;
    history.pushState({ index: shown }, "", url);
  };
  return {
    mark(next: boolean) {
      unsaved = next;
    },
    mayLeave: mayLeaveNow,
    push,
    /** Shows `url` in place of the current entry, which keeps its index. */
    replace(url: string) {
      history.replaceState({ index: shown }, "", url);
    },
    /** After a popstate: whether the Shell shows the new location. The popstate of an undo shows nothing. */
    popped(state: unknown): boolean {
      const index = indexOf(state);
      if (undoing && index === shown) {
        undoing = false;
        return false;
      }
      undoing = false;
      if (mayLeaveNow()) {
        if (index !== undefined) shown = index;
        return true;
      }
      if (index === undefined) {
        // An entry without an index cannot be undone with `go`, so the shown destination comes back as a new entry.
        push(shownPath());
      } else {
        undoing = true;
        history.go(shown - index);
      }
      return false;
    },
    warnsOnUnload: () => unsaved && !signedOut,
    async signOut(logout: () => Promise<boolean>): Promise<"stayed" | "failed" | "signed-out"> {
      if (!mayLeaveNow()) return "stayed";
      if (!(await logout())) return "failed";
      signedOut = true;
      return "signed-out";
    },
  };
}
