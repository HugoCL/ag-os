import type { AppState } from "../../agent/src/app-spec";
import { Card, Field, Select } from "./ui";

export type IdentifiedRow = { id: string; values: string[] };

export function identified(row: AppState[string][number]): row is IdentifiedRow {
  return "values" in row && typeof row.id === "string";
}

function RecordFields({ labels, row }: { labels: string[]; row: IdentifiedRow }) {
  return (
    <dl className="composition-record-fields">
      {labels.map((label, index) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{row.values[index]}</dd>
        </div>
      ))}
    </dl>
  );
}

export function RecordDetail({
  title,
  labels,
  row,
}: {
  title: string;
  labels: string[];
  row: IdentifiedRow | undefined;
}) {
  return (
    <Card title={title}>
      <div aria-live="polite">
        {row ? (
          <RecordFields labels={labels} row={row} />
        ) : (
          <p className="ag-muted">Selecciona un registro de la tabla para ver sus detalles.</p>
        )}
      </div>
    </Card>
  );
}

export function RecordBoard({
  title,
  labels,
  rows,
  status,
  pending,
  move,
}: {
  title: string;
  labels: string[];
  rows: IdentifiedRow[];
  status: { index: number; options: string[] };
  pending: boolean;
  move: ((id: string, next: string) => void) | undefined;
}) {
  return (
    <Card title={title}>
      <div className="composition-board">
        {status.options.map((stage) => (
          <section key={stage} className="composition-stage" aria-label={stage}>
            <h3>{stage}</h3>
            <ul>
              {rows
                .filter((row) => row.values[status.index] === stage)
                .map((row) => (
                  <li key={row.id}>
                    <RecordFields labels={labels} row={row} />
                    {move && (
                      <Field label="Mover a">
                        <Select
                          value={stage}
                          options={status.options}
                          disabled={pending}
                          onValueChange={(next) => move(row.id, next)}
                        />
                      </Field>
                    )}
                  </li>
                ))}
            </ul>
          </section>
        ))}
      </div>
    </Card>
  );
}
