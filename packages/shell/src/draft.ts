import { APICallError } from "ai";

export function rejectedPrompt(error: unknown, prompt: string): string | undefined {
  return APICallError.isInstance(error) && error.statusCode === 403 ? prompt : undefined;
}

/** `narrow`: at 900px and below, where an open draft replaces the chat and a closed one hides behind its opener. */
export type DraftLayout = { narrow: boolean; open: boolean };

/**
 * Where focus goes when crossing 900px hid the focused control: the opener when the draft is hidden, else the draft's
 * title. Focus that the crossing left visible stays put.
 */
export function draftFocus(before: DraftLayout, after: DraftLayout, hidden: boolean): "opener" | "heading" | null {
  if (!hidden || before.narrow === after.narrow) return null;
  return after.narrow && !after.open ? "opener" : "heading";
}
