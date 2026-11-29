export type SourceSelection = { workspaceId: string | null; ids: string[] };

export function scopeSourceSelection(selection: SourceSelection, workspaceId: string | null): SourceSelection {
  return selection.workspaceId === workspaceId ? selection : { workspaceId, ids: [] };
}
