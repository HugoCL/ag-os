import { getToolName } from "ai";
import type { ReactNode } from "react";
import { appSpecSchema } from "../../agent/src/app-spec";
import { Tool, type ToolDetails, type ToolPart } from "./ui";
import { UiSurfacePart } from "./ui-surface-part";

/**
 * The tools whose details a person may see, by name, each as the fields its schema validates. Any other tool, and a
 * dynamic tool that shares one of these names, shows its name and state only.
 */
const toolDetails = new Map<string, ToolDetails>([
  [
    "proposeApp",
    (part) => {
      const spec = appSpecSchema.safeParse(part.input);
      return spec.success
        ? [
            { label: "Título", value: spec.data.title },
            { label: "Elementos", value: spec.data.items.join("\n") },
          ]
        : undefined;
    },
  ],
]);

/** How the Shell draws a tool part: `displayUi` as its generated view, any other tool as a `Tool` line. */
export function renderTool(part: ToolPart): ReactNode {
  const name = getToolName(part);
  if (part.type === "dynamic-tool") return name === "displayUi" ? null : undefined;
  if (name === "displayUi") return <UiSurfacePart part={part} />;
  const details = toolDetails.get(name);
  return details ? <Tool part={part} details={details} /> : undefined;
}
