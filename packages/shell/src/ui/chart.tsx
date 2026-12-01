// Adapted from shadcn/ui's MIT-licensed chart component. https://ui.shadcn.com/docs/components/chart
import { type ComponentProps, type CSSProperties, createContext, useContext } from "react";
import { ResponsiveContainer, Tooltip, type TooltipContentProps } from "recharts";
import "./chart.css";

type ChartConfig = Record<string, { label: string; color: string }>;
const ChartContext = createContext<ChartConfig>({});

export function ChartContainer({
  config,
  children,
}: {
  config: ChartConfig;
  children: ComponentProps<typeof ResponsiveContainer>["children"];
}) {
  const colors = Object.fromEntries(Object.entries(config).map(([key, { color }]) => [`--color-${key}`, color]));
  return (
    <ChartContext.Provider value={config}>
      <div data-slot="chart" className="ag-chart" style={colors as CSSProperties}>
        <ResponsiveContainer initialDimension={{ width: 320, height: 240 }}>{children}</ResponsiveContainer>
      </div>
    </ChartContext.Provider>
  );
}

export const ChartTooltip = Tooltip;

export function ChartTooltipContent({
  active,
  payload,
  label,
  format,
}: Pick<TooltipContentProps, "active" | "payload" | "label"> & { format: (value: number) => string }) {
  const config = useContext(ChartContext);
  if (!active || !payload?.length) return null;
  return (
    <div className="ag-chart-tooltip" role="status" aria-live="polite" aria-atomic="true">
      <strong>{label}</strong>
      {payload.map((item) => (
        <div className="ag-chart-tooltip-row" key={String(item.dataKey)}>
          <span className="ag-chart-indicator" style={{ background: item.color }} />
          <span>{config[String(item.dataKey)]?.label ?? item.name}</span>
          <strong>{typeof item.value === "number" ? format(item.value) : item.value}</strong>
        </div>
      ))}
    </div>
  );
}
