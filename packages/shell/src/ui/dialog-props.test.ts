import { test } from "node:test";
import type { DialogProps } from "./dialog.tsx";

// `pnpm typecheck` is the assertion: each @ts-expect-error fails to compile once the contract loosens.
test("a modal Dialog needs onOpenChange, and an inline one takes no open state", () => {
  // @ts-expect-error a controlled modal without its callback
  const withoutCallback: DialogProps = { open: true, title: "Configuración" };
  // @ts-expect-error an inline dialog is not opened or closed
  const inlineWithOpen: DialogProps = { inline: true, open: true, title: "Configuración" };
  const modal: DialogProps = { open: false, onOpenChange: () => {}, title: "Configuración" };
  const inline: DialogProps = { inline: true, title: "Configuración" };
  void [withoutCallback, inlineWithOpen, modal, inline];
});
