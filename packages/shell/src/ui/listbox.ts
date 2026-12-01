// Select's keyboard model and list placement, kept free of React and the DOM so node:test can drive them.

export type ListboxOption = { label: string; disabled?: boolean };
export type ListboxState = { open: boolean; active: number; typed: string; typedAt: number };
export type ListboxResult = {
  state: ListboxState;
  /** Index of the option to commit as the value. Unset when the key confirms the value already chosen. */
  choose?: number;
  /** The trigger should cancel the key's default action. */
  handled: boolean;
};

export const closedListbox: ListboxState = { open: false, active: -1, typed: "", typedAt: 0 };
const typeaheadMs = 600;

const enabled = (options: readonly ListboxOption[], index: number) =>
  index >= 0 && index < options.length && !options[index]?.disabled;

function step(options: readonly ListboxOption[], from: number, by: 1 | -1) {
  let index = from;
  for (let n = 0; n < options.length; n++) {
    index = (index + by + options.length) % options.length;
    if (enabled(options, index)) return index;
  }
  return from;
}

export function openListbox(options: readonly ListboxOption[], selected: number, state = closedListbox): ListboxState {
  return { ...state, open: true, active: enabled(options, selected) ? selected : step(options, -1, 1) };
}

export function listboxKey(
  options: readonly ListboxOption[],
  selected: number,
  state: ListboxState,
  key: string,
  now: number,
  /** Ctrl, Meta or Alt is held: the key belongs to the browser or the system, not to the list. */
  modified = false,
): ListboxResult {
  if (modified) return { state, handled: false };
  if (key.length === 1 && key !== " ") {
    const typed = (now - state.typedAt > typeaheadMs ? "" : state.typed) + key.toLowerCase();
    const next = { ...state, typed, typedAt: now };
    const match = options.findIndex(
      (option, index) => enabled(options, index) && option.label.toLowerCase().startsWith(typed),
    );
    if (match < 0) return { state: next, handled: false };
    if (state.open) return { state: { ...next, active: match }, handled: true };
    return match === selected ? { state: next, handled: true } : { state: next, choose: match, handled: true };
  }
  if (!state.open) {
    if (key === "ArrowDown" || key === "ArrowUp" || key === "Enter" || key === " ") {
      return { state: openListbox(options, selected, state), handled: true };
    }
    return { state, handled: false };
  }
  const closed = { ...state, open: false, active: -1 };
  switch (key) {
    case "Tab":
      return { state: closed, handled: false };
    case "Escape":
      return { state: closed, handled: true };
    case "Enter":
    case " ":
      return enabled(options, state.active) && state.active !== selected
        ? { state: closed, choose: state.active, handled: true }
        : { state: closed, handled: true };
    case "ArrowDown":
      return { state: { ...state, active: step(options, state.active, 1) }, handled: true };
    case "ArrowUp":
      return { state: { ...state, active: step(options, state.active, -1) }, handled: true };
    case "Home":
      return { state: { ...state, active: step(options, -1, 1) }, handled: true };
    case "End":
      return { state: { ...state, active: step(options, 0, -1) }, handled: true };
    default:
      return { state, handled: false };
  }
}

export type ListPlacement = { side: "up" | "down"; maxHeight: number };

/**
 * Below if the list fits, else above if it fits there, else the roomier side.
 * The list is capped to the room on its side, so it never spills out of a Dialog.
 */
export function placeList(height: number, below: number, above: number): ListPlacement {
  const side = height <= below || (height > above && below >= above) ? "down" : "up";
  return { side, maxHeight: Math.max(0, Math.min(height, side === "down" ? below : above)) };
}
