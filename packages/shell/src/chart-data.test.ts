import assert from "node:assert/strict";
import { test } from "node:test";
import { chartNumberFormat, monthlySeries } from "./chart-data.ts";

test("charts total regions by month in chronological order, retaining zero months", () => {
  const rows = [
    { month: "2026-02", region: "Sur", revenue: 0, target: 0, orders: 0 },
    { month: "2026-01", region: "Norte", revenue: 1200, target: 1500, orders: 12 },
    { month: "2026-01", region: "Sur", revenue: 800, target: 900, orders: 8 },
  ];
  for (const [metric, value] of [
    ["revenue", 2000],
    ["orders", 20],
  ] as const) {
    assert.deepEqual(monthlySeries(rows, metric), [
      { month: "2026-01", value },
      { month: "2026-02", value: 0 },
    ]);
  }
  assert.deepEqual(monthlySeries([], "revenue"), []);
});

test("revenue uses USD while orders stay counts", () => {
  for (const metric of ["revenue", "orders"] as const) {
    const format = chartNumberFormat(metric);
    assert.equal(format.resolvedOptions().style, metric === "orders" ? "decimal" : "currency");
    assert.equal(format.resolvedOptions().maximumFractionDigits, 0);
    assert.equal(chartNumberFormat(metric, true).resolvedOptions().notation, "compact");
    assert.equal(chartNumberFormat(metric, true).resolvedOptions().style, "decimal");
  }
  assert.match(chartNumberFormat("revenue", true).format(135000), /^135\s+mil$/u);
});
