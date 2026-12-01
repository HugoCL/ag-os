import { getToolName } from "ai";
import type { ReactNode } from "react";
import { appSpecSchema } from "../../agent/src/app-spec";
import { Tool, type ToolDetails, type ToolPart } from "./ui";
import { UiSurfacePart } from "./ui-surface-part";

/**
 * The tools a person may see in detail, by name: a human title and the fields its schema validates. Any other tool,
 * and a dynamic tool that shares one of these names, shows its name and state only.
 */
const knownTools = new Map<string, { title: string; details: ToolDetails }>([
  [
    "proposeApp",
    {
      title: "Borrador de app",
      details: (part) => {
        const spec = appSpecSchema.safeParse(part.input);
        return spec.success
          ? [
              { label: "Título", value: spec.data.title },
              ...(spec.data.version === 1 ? [{ label: "Elementos", value: spec.data.items.join("\n") }] : []),
            ]
          : undefined;
      },
    },
  ],
  ["proposeSourcedApp", { title: "Borrador de app", details: () => undefined }],
]);

/** How the Shell draws a tool part: `displayUi` as its generated view, any other tool as a `Tool` line. */
export function renderTool(part: ToolPart): ReactNode {
  const name = getToolName(part);
  if (part.type === "dynamic-tool") return name === "displayUi" ? null : undefined;
  if (name === "displayUi") return <UiSurfacePart part={part} />;
  const known = knownTools.get(name);
  return known ? <Tool part={part} title={known.title} details={known.details} /> : undefined;
}
