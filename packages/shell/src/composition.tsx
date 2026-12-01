import { type CSSProperties, type ReactNode, useState } from "react";
import { Bar, BarChart, CartesianGrid, Line, LineChart, XAxis, YAxis } from "recharts";
import {
  type AppBlock,
  type AppState,
  boardStatusField,
  type CompositionSpec,
  compositionBlocks,
  type SalesSnapshot,
} from "../../agent/src/app-spec";
import { chartNumberFormat, monthlySeries } from "./chart-data.ts";
import { identified, RecordBoard, RecordDetail } from "./composition-records";
import { Badge, Button, Card, Field, Input, Select, UiSurface } from "./ui";
import { ChartContainer, ChartTooltip, ChartTooltipContent } from "./ui/chart";

export type CompositionView = { spec: CompositionSpec; snapshot?: SalesSnapshot | null; state?: AppState };
type Action = (action: "add" | "toggle" | "setStatus", body: Record<string, unknown>) => Promise<boolean>;
type FilterField = Extract<AppBlock, { kind: "filters" }>["fields"][number];
type SalesSelection = Partial<Record<FilterField, string>>;
type SalesRows = SalesSnapshot["rows"];

function TableScroll({ title, children }: { title: string; children: ReactNode }) {
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex lint/a11y/noRedundantRoles: Expose a named region that Safari keyboard users can scroll.
    <section className="composition-table" tabIndex={0} role="region" aria-label={title}>
      {children}
    </section>
  );
}

const integers = new Intl.NumberFormat("es");
const money = new Intl.NumberFormat("es", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
const percent = new Intl.NumberFormat("es", { style: "percent", maximumFractionDigits: 1 });
const fields = { month: "Mes", region: "Región", revenue: "Ingresos", target: "Meta", orders: "Pedidos" };
const all = { month: "Todos los meses", region: "Todas las regiones" };
const sum = (rows: SalesSnapshot["rows"], metric: "revenue" | "target" | "orders") =>
  rows.reduce((total, row) => total + row[metric], 0);

export function salesView(rows: SalesRows, filterFields: FilterField[], selection: SalesSelection) {
  const filters = filterFields.map((field) => {
    const values = [...new Set(rows.map((row) => row[field]))].sort((a, b) => a.localeCompare(b, "es"));
    const value = selection[field] ?? "";
    return {
      field,
      options: [{ value: "", label: all[field] }, ...values.map((value) => ({ value, label: value }))],
      value: values.includes(value) ? value : "",
    };
  });
  return {
    filters,
    rows: rows.filter((row) => filters.every(({ field, value }) => !value || row[field] === value)),
  };
}

function Chart({ block, rows }: { block: Extract<AppBlock, { kind: "chart" }>; rows: SalesSnapshot["rows"] }) {
  const data = monthlySeries(rows, block.metric);
  const format = chartNumberFormat(block.metric);
  const compact = chartNumberFormat(block.metric, true);
  const CartesianChart = block.style === "bar" ? BarChart : LineChart;
  const colors = { revenue: "var(--chart-1)", orders: "var(--chart-4)" };
  if (!data.length) return <p className="ag-hint">Sin datos para mostrar.</p>;
  return (
    <>
      <p className="ag-hint">
        {fields[block.metric]}
        {block.metric === "revenue" ? " · USD" : ""}
      </p>
      <ChartContainer config={{ value: { label: fields[block.metric], color: colors[block.metric] } }}>
        <CartesianChart
          accessibilityLayer
          data={data}
          margin={{ top: 12, right: 12, left: 0, bottom: 0 }}
          aria-label={block.title}
        >
          <CartesianGrid vertical={false} />
          <XAxis
            dataKey="month"
            tick={{ fill: "var(--muted-foreground)" }}
            tickLine={false}
            axisLine={false}
            tickMargin={10}
            minTickGap={24}
          />
          <YAxis
            tick={{ fill: "var(--muted-foreground)" }}
            tickLine={false}
            axisLine={false}
            width={64}
            tickFormatter={(value: number) => compact.format(value)}
            allowDecimals={false}
          />
          <ChartTooltip
            content={(props) => <ChartTooltipContent {...props} format={(value) => format.format(value)} />}
          />
          {block.style === "bar" ? (
            <Bar
              dataKey="value"
              fill="var(--color-value)"
              radius={[4, 4, 0, 0]}
              maxBarSize={56}
              isAnimationActive={false}
            />
          ) : (
            <Line
              dataKey="value"
              type="monotone"
              stroke="var(--color-value)"
              strokeWidth={2}
              dot={{ r: 3, fill: "var(--color-value)" }}
              activeDot={{ r: 5 }}
              isAnimationActive={false}
            />
          )}
        </CartesianChart>
      </ChartContainer>
      <details className="composition-chart-data">
        <summary>Ver datos</summary>
        <TableScroll title={`Datos de ${block.title}`}>
          <table aria-label={`Datos de ${block.title}`}>
            <thead>
              <tr>
                <th scope="col">Mes</th>
                <th scope="col">{fields[block.metric]}</th>
              </tr>
            </thead>
            <tbody>
              {data.map(({ month, value }) => (
                <tr key={month}>
                  <th scope="row">{month}</th>
                  <td>{format.format(value)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
      </details>
    </>
  );
}

function Entry({
  block,
  act,
  pending,
}: {
  block: Extract<AppBlock, { kind: "form" }>;
  act?: Action | undefined;
  pending: boolean;
}) {
  const fields = "fields" in block ? block.fields : [{ kind: "text" as const, label: block.label }];
  const [values, setValues] = useState<string[]>([]);
  const ready = fields.every((_, index) => values[index]?.trim());
  if (!act) return <Card title={block.title} description={fields.map(({ label }) => label).join(" · ")} />;
  return (
    <Card title={block.title}>
      <form
        className="composition-entry"
        onSubmit={async (event) => {
          event.preventDefault();
          if (
            ready &&
            (await act("add", {
              collection: block.collection,
              ...("fields" in block ? { values } : { text: values[0] }),
            }))
          )
            setValues([]);
        }}
      >
        {fields.map((field, index) => {
          const value = values[index] ?? "";
          const update = (next: string) =>
            setValues((current) => fields.map((_, at) => (at === index ? next : (current[at] ?? ""))));
          return (
            <Field key={field.label} label={field.label} required>
              {field.kind === "select" ? (
                <Select value={value} options={field.options} onValueChange={update} disabled={pending} />
              ) : (
                <Input
                  value={value}
                  onChange={(event) => update(event.target.value)}
                  maxLength={120}
                  disabled={pending}
                />
              )}
            </Field>
          );
        })}
        <Button type="submit" disabled={pending || !ready}>
          {block.action ?? "Añadir"}
        </Button>
      </form>
    </Card>
  );
}

export function Composition({
  spec,
  snapshot,
  state,
  act,
  pending = false,
}: CompositionView & { act?: Action; pending?: boolean }) {
  const blocks = compositionBlocks(spec);
  const [selectedRows, setSelectedRows] = useState<Record<string, string>>({});
  const [selection, setSelection] = useState<SalesSelection>({});
  const { rows: sales, filters } = salesView(
    snapshot?.rows ?? [],
    [...new Set(blocks.flatMap((block) => (block.kind === "filters" ? block.fields : [])))],
    selection,
  );
  function render(block: AppBlock) {
    if (block.kind === "badge") return <Badge tone="signal">{block.text}</Badge>;
    if (block.kind === "text")
      return (
        <Card title={block.title}>
          <p>{block.text}</p>
        </Card>
      );
    if (block.kind === "form") return <Entry block={block} act={act} pending={pending} />;
    if (block.kind === "filters")
      return (
        <Card title={block.title}>
          <div className="composition-entry">
            {filters
              .filter(({ field }) => block.fields.includes(field))
              .map(({ field, options, value }) => (
                <Field key={field} label={fields[field]}>
                  <Select
                    options={options}
                    value={value}
                    disabled={!act || options.length === 1}
                    onValueChange={(value) => setSelection((current) => ({ ...current, [field]: value }))}
                  />
                </Field>
              ))}
          </div>
        </Card>
      );
    if (block.kind === "stat") {
      const target = sum(sales, "target");
      const revenue = sum(sales, "revenue");
      const value = !sales.length
        ? "—"
        : block.metric === "revenue"
          ? money.format(revenue)
          : block.metric === "orders"
            ? integers.format(sum(sales, "orders"))
            : target
              ? percent.format(revenue / target)
              : "—";
      return (
        <Card title={block.title}>
          {sales.length && block.metric === "revenue" ? (
            <div className="composition-stat">
              <span>{integers.format(revenue)}</span> <small>USD</small>
            </div>
          ) : (
            <strong className="composition-stat">
              <span>{value}</span>
            </strong>
          )}
        </Card>
      );
    }
    if (block.kind === "chart")
      return (
        <Card title={block.title}>
          <Chart block={block} rows={sales} />
        </Card>
      );
    if (block.kind === "table" && block.binding === "sales")
      return (
        <Card title={block.title}>
          {snapshot && !sales.length && <p className="ag-muted">No hay ventas con estos filtros.</p>}
          <TableScroll title={block.title}>
            <table aria-label={block.title}>
              <thead>
                <tr>
                  {block.columns.map((field) => (
                    <th key={field} scope="col">
                      {fields[field]}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {sales.map((row) => (
                  <tr key={`${row.month}:${row.region}`}>
                    {block.columns.map((field) => (
                      <td key={field} className={field === "region" ? undefined : "composition-number"}>
                        {field === "revenue" || field === "target"
                          ? money.format(row[field])
                          : field === "orders"
                            ? integers.format(row[field])
                            : row[field]}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroll>
        </Card>
      );
    const collection = block.collection;
    const seed = blocks.find((item) => item.kind === "checklist" && item.collection === collection);
    const form = blocks.find((item) => item.kind === "form" && item.collection === collection);
    const columns = form?.kind === "form" && "fields" in form ? form.fields : undefined;
    const rows =
      state && Object.hasOwn(state, collection)
        ? (state[collection] ?? [])
        : seed?.kind === "checklist"
          ? seed.items.map((text) => ({ text, done: false }))
          : [];
    const selectedId = Object.hasOwn(selectedRows, collection) ? selectedRows[collection] : undefined;
    if (block.kind === "detail") {
      const row = rows.filter(identified).find((row) => row.id === selectedId);
      return <RecordDetail title={block.title} labels={columns?.map((field) => field.label) ?? []} row={row} />;
    }
    if (block.kind === "board") {
      const status = columns && boardStatusField(columns, block.statusField);
      return columns && status ? (
        <RecordBoard
          title={block.title}
          labels={columns.map((field) => field.label)}
          rows={rows.filter(identified)}
          status={status}
          pending={pending}
          move={act && ((id, status) => void act("setStatus", { collection, id, status }))}
        />
      ) : null;
    }
    if (block.kind === "checklist")
      return (
        <UiSurface
          checklist={{ title: block.title, items: rows.filter((row) => "text" in row) }}
          {...(act
            ? { onToggle: (index: number, done: boolean) => void act("toggle", { collection, index, done }) }
            : {})}
          disabled={pending}
        />
      );
    const master =
      block.kind === "table" && blocks.some((item) => item.kind === "detail" && item.collection === collection);
    const tableColumns = master ? columns?.slice(0, 1) : columns;
    return (
      <Card title={block.title}>
        {!rows.length && !(block.kind === "table" && columns) ? (
          <p className="ag-muted">Todavía no hay registros.</p>
        ) : block.kind === "table" ? (
          <TableScroll title={block.title}>
            <table aria-label={block.title}>
              <thead>
                <tr>
                  {tableColumns ? (
                    tableColumns.map(({ label }) => (
                      <th key={label} scope="col">
                        {label}
                      </th>
                    ))
                  ) : (
                    <>
                      <th scope="col">Registro</th>
                      <th scope="col">Estado</th>
                    </>
                  )}
                </tr>
              </thead>
              <tbody>
                {rows.map((row, index) => (
                  <tr key={identified(row) ? row.id : index}>
                    {"values" in row ? (
                      tableColumns?.map(({ label }, at) => (
                        <td key={label}>
                          {master && identified(row) ? (
                            <Button
                              variant="ghost"
                              size="sm"
                              aria-pressed={selectedId === row.id}
                              onClick={() => setSelectedRows((current) => ({ ...current, [collection]: row.id }))}
                            >
                              {row.values[at]}
                            </Button>
                          ) : (
                            row.values[at]
                          )}
                        </td>
                      ))
                    ) : (
                      <>
                        <td>{row.text}</td>
                        <td>
                          <Badge tone={row.done ? "success" : "neutral"}>{row.done ? "Completo" : "Pendiente"}</Badge>
                        </td>
                      </>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroll>
        ) : (
          <ul>
            {rows.map((row, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: Rows are append-only and may repeat.
              <li key={index}>{"values" in row ? row.values.join(" · ") : row.text}</li>
            ))}
          </ul>
        )}
        {block.kind === "table" && columns && !rows.length && <p className="ag-muted">Todavía no hay registros.</p>}
      </Card>
    );
  }
  return (
    <div className="composition">
      {spec.sections.map((section, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: Layout positions do not change after confirmation.
        <section key={`section-${index}`}>
          {section.title && <h2>{section.title}</h2>}
          <div className="composition-columns" style={{ "--columns": section.columns.length } as CSSProperties}>
            {section.columns.map(({ blocks }, column) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: Layout positions do not change after confirmation.
              <div className="composition-column" key={`column-${column}`}>
                {blocks.map((block, index) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: Layout positions do not change after confirmation.
                  <div key={`${index}:${block.kind}`}>{render(block)}</div>
                ))}
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
