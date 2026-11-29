const maxRows = 100;

export type SourceSelection = { resultId: string; rowIds: number[] };

export function parseSourceSelection(input: Record<string, unknown>): SourceSelection | undefined {
  const { resultId, rowIds } = input;
  if (
    Object.keys(input).length !== 2 ||
    typeof resultId !== "string" ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(resultId) ||
    !Array.isArray(rowIds) ||
    !rowIds.length ||
    rowIds.length > maxRows ||
    !rowIds.every((id) => Number.isInteger(id) && id >= 0 && id < maxRows) ||
    new Set(rowIds).size !== rowIds.length
  )
    return;
  return { resultId, rowIds: rowIds.toSorted((a, b) => a - b) };
}

export function sourceRows(value: unknown, credential: string): string[] | undefined {
  if (!value || typeof value !== "object" || !("rows" in value)) return;
  const rows = value.rows;
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > maxRows) return;
  if (
    !rows.every(
      (row): row is string =>
        typeof row === "string" &&
        row.length <= 120 &&
        row.trim().length > 0 &&
        row.isWellFormed() &&
        !/[\p{Cc}\p{Cf}]/u.test(row) &&
        !row.includes(credential),
    )
  )
    return;
  return rows;
}
