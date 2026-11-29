export type SourceSelection = { workspaceId: string | null; ids: string[] | undefined };

export function scopeSourceSelection(selection: SourceSelection, workspaceId: string | null): SourceSelection {
  return selection.workspaceId === workspaceId ? selection : { workspaceId, ids: undefined };
}

export function sourcesForRetry(selected: string[] | undefined, previous: string[] | undefined): string[] {
  return selected ?? previous ?? [];
}
