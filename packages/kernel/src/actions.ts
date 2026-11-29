import type { ActionState } from "@ag-os/protocol";
import { StoreInputError } from "@ag-os/protocol";

const next: Record<ActionState, readonly ActionState[]> = {
  proposed: ["approved", "denied"],
  approved: ["applying", "denied"],
  applying: ["applied", "failed", "unknown"],
  unknown: ["approved", "denied"],
  applied: [],
  failed: [],
  denied: [],
};

export function transition(from: ActionState | null, to: ActionState): ActionState {
  if (from === null ? to === "proposed" : next[from].includes(to)) return to;
  throw new StoreInputError("Transición de acción no permitida.");
}
