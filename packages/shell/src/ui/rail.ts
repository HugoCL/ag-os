export type RailItem = { id: string; title: string; href?: string | undefined };
/** A view is a destination that is not a chat or an app, such as Agentes. */
export type RailKind = "view" | "chat" | "app";
export type RailRow = RailItem & { current: boolean };
export type RailSection = {
  kind: RailKind;
  label: string;
  /** Shown when the list has loaded and is empty. */
  empty: string;
  /** `undefined` while the list has not loaded: no rows and no sentence. */
  rows: RailRow[] | undefined;
};

const sections = [
  { kind: "chat", label: "Chats", empty: "Aún no tienes chats." },
  { kind: "app", label: "Apps", empty: "Aún no tienes apps." },
] as const;

/** Marks the row on screen. */
export function markCurrent(items: readonly RailItem[], current: string | undefined): RailRow[] {
  return items.map((item) => ({ ...item, current: current !== undefined && item.id === current }));
}

/** The rail's lists in order, with the row on screen marked. */
export function railSections(
  lists: Record<"chat" | "app", readonly RailItem[] | undefined>,
  current: string | undefined,
): RailSection[] {
  return sections.map((section) => {
    const items = lists[section.kind];
    return { ...section, rows: items && markCurrent(items, current) };
  });
}

/** Width at which the rail hides behind the toggle. ui.css uses the same value. */
export const narrowRail = "(max-width: 720px)";

/** `open`: the rail shows over the panel at 720px and below. */
export type RailLayout = { narrow: boolean; open: boolean };

/**
 * Where focus goes when the narrow rail opens or closes. Above 720px the rail is always shown and focus stays put.
 * Narrowing the window hides the rail, so focus inside it moves to the toggle instead of falling to the page.
 */
export function railFocus(before: RailLayout, after: RailLayout, focusInRail: boolean): "rail" | "toggle" | null {
  if (!after.narrow) return null;
  if (!before.narrow) return focusInRail && !after.open ? "toggle" : null;
  if (before.open === after.open) return null;
  return after.open ? "rail" : "toggle";
}

export type RailEvent =
  | { type: "keydown"; key: string; handled: boolean; inDialog: boolean }
  /** `inside`: on the rail or on its toggle, whose own click opened it. */
  | { type: "press"; inside: boolean; inDialog: boolean };

/**
 * Whether an event closes the open narrow rail: Escape, or a press outside it. A dialog opened from the rail keeps it
 * open, and so does an Escape that a control inside it already used (an open Select list).
 */
export function railDismissed(event: RailEvent): boolean {
  if (event.inDialog) return false;
  return event.type === "keydown" ? event.key === "Escape" && !event.handled : !event.inside;
}
