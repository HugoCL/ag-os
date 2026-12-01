import type { AppBlock, SalesSnapshot } from "../../agent/src/app-spec.ts";

type Metric = Extract<AppBlock, { kind: "chart" }>["metric"];

export function monthlySeries(rows: SalesSnapshot["rows"], metric: Metric) {
  const totals = new Map<string, number>();
  for (const row of rows) totals.set(row.month, (totals.get(row.month) ?? 0) + row[metric]);
  return [...totals].sort(([a], [b]) => a.localeCompare(b)).map(([month, value]) => ({ month, value }));
}

export function chartNumberFormat(metric: Metric, compact = false) {
  return new Intl.NumberFormat("es", {
    ...(!compact && metric === "revenue" ? { style: "currency", currency: "USD" } : {}),
    maximumFractionDigits: compact ? 1 : 0,
    ...(compact ? { notation: "compact" } : {}),
  });
}
