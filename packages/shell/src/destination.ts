/** Where the person is in the Shell, read from the URL. It drives the panel, its bar and the rail's current row. */
export type Destination =
  | { kind: "new-chat"; appBrief: boolean }
  | { kind: "chat"; chatId: string }
  | { kind: "agents" }
  | { kind: "apps" }
  | { kind: "app"; appId: string };

const chatPath = /^\/shell\/chats\/([A-Za-z0-9-]+)$/;
const appPath = /^\/shell\/apps\/([A-Za-z0-9-]+)$/;

/** Any other path under /shell is a new chat. */
export function parseDestination(pathname: string, search: string): Destination {
  if (pathname === "/shell/agents") return { kind: "agents" };
  if (pathname === "/shell/apps") return { kind: "apps" };
  const appId = pathname.match(appPath)?.[1];
  if (appId) return { kind: "app", appId };
  const chatId = pathname.match(chatPath)?.[1];
  if (chatId) return { kind: "chat", chatId };
  return { kind: "new-chat", appBrief: search === "?createApp=1" };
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
  }
}

type Named = { id: string; title: string };

/** The bar's title. A chat or an app missing from its list, or still loading, gets a generic name. */
export function destinationTitle(
  destination: Destination,
  chats: readonly Named[],
  apps: readonly Named[] | undefined,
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
      return apps?.find(({ id }) => id === destination.appId)?.title ?? "App";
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
    case "apps":
      return { row: undefined, appList: true };
    case "new-chat":
      return { row: undefined, appList: false };
  }
}
