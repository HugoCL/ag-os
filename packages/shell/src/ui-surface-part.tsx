import type { ToolUIPart } from "ai";
import { useState } from "react";
import { uiSurfaceSchema } from "../../agent/src/ui-surface";
import { Button, Dialog, UiSurface } from "./ui";

/** A `displayUi` result: the model's payload, validated against catalog version 1, or the refusal. */
export function UiSurfacePart({ part }: { part: ToolUIPart }) {
  const [previewing, setPreviewing] = useState(false);
  if (part.state !== "output-available" && part.state !== "output-error") return null;
  const surface = part.state === "output-available" ? uiSurfaceSchema.safeParse(part.output) : undefined;
  if (!surface?.success) return <UiSurface surface={undefined} />;

  return (
    <div className="ag-generated">
      <UiSurface surface={surface.data} />
      <Button variant="outline" size="sm" onClick={() => setPreviewing(true)}>
        Vista previa de app
      </Button>
      <Dialog
        open={previewing}
        onOpenChange={setPreviewing}
        title="Vista previa de app"
        description="Solo lectura. No se ha creado ninguna app."
      >
        <UiSurface surface={surface.data} />
      </Dialog>
    </div>
  );
}
