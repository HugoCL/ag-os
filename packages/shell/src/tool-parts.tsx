import { getToolName } from "ai";
import type { ReactNode } from "react";
import type { ToolPart } from "./ui";
import { UiSurfacePart } from "./ui-surface-part";

/** How the Shell draws a tool part: `displayUi` as its generated view, any other tool as the default `Tool` line. */
export function renderTool(part: ToolPart): ReactNode {
  if (getToolName(part) !== "displayUi") return undefined;
  return part.type === "dynamic-tool" ? null : <UiSurfacePart part={part} />;
}
