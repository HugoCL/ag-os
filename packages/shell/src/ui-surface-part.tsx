import type { ToolUIPart } from "ai";
import { useId, useRef } from "react";
import { uiSurfaceSchema } from "../../agent/src/ui-surface";
import { UiSurface } from "./ui-surface";

export function UiSurfacePart({ part }: { part: ToolUIPart }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  if (part.state !== "output-available" && part.state !== "output-error") return null;
  const surface = part.state === "output-available" ? uiSurfaceSchema.safeParse(part.output) : undefined;
  if (!surface?.success) return <p role="status">No se pudo mostrar la vista generada.</p>;

  return (
    <>
      <UiSurface surface={surface.data} />
      <button type="button" onClick={() => dialog.current?.showModal()}>
        Vista previa de app
      </button>
      <dialog ref={dialog} className="ui-preview" aria-labelledby={title}>
        <h2 id={title}>Vista previa de app</h2>
        <p className="muted">Solo lectura. No se ha creado ninguna app.</p>
        <UiSurface surface={surface.data} />
        <form method="dialog">
          <button type="submit">Cerrar vista previa</button>
        </form>
      </dialog>
    </>
  );
}
