import { test } from "node:test";
import type { UiSurfaceV1 } from "../../../agent/src/ui-surface.ts";
import type { ModelSurface, UiSurfaceProps } from "./surface.tsx";

// `pnpm typecheck` is the assertion: each @ts-expect-error fails to compile once the boundary loosens.
test("UiSurface takes a parsed model surface or an app checklist, never an unchecked object", () => {
  // The catalog's own shape, so the brand is the only thing missing.
  const payload: UiSurfaceV1 = { version: 1, blocks: [{ kind: "summary", title: "Plan", text: "Empieza hoy." }] };
  // @ts-expect-error a payload that did not pass parseModelSurface
  const unchecked: UiSurfaceProps = { surface: payload };
  // @ts-expect-error app rows carry their text and state together, not a model's bare strings
  const bareRows: UiSurfaceProps = { checklist: { title: "Tareas", items: ["Cajas"] } };
  // @ts-expect-error saving needs a running app's onToggle
  const savingDraft: UiSurfaceProps = { checklist: { title: "Tareas", items: [] }, disabled: true };
  const parsed = (surface: ModelSurface) => {
    // @ts-expect-error a model surface has no app state to toggle
    const toggled: UiSurfaceProps = { surface, onToggle: () => {} };
    // @ts-expect-error one variant at a time
    const both: UiSurfaceProps = { surface, checklist: { title: "Tareas", items: [] } };
    const model: UiSurfaceProps = { surface };
    return [toggled, both, model];
  };

  const refused: UiSurfaceProps = { surface: undefined };
  const draft: UiSurfaceProps = { checklist: { title: "Tareas", items: [{ text: "Cajas" }] } };
  const app: UiSurfaceProps = {
    checklist: { title: "Tareas", items: [{ text: "Cajas", done: true }] },
    onToggle: () => {},
    disabled: false,
  };
  void [unchecked, bareRows, savingDraft, parsed, refused, draft, app];
});
