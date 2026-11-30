import { Button, Icon, cx } from "./primitives.jsx";

const { useState, useId } = React;

/* The catalog of UiSurface blocks. Every block renders plain text from a bounded payload:
   no markup, no styles, no URLs and no actions come from the model (ADR 0015).
   `summary` and `checklist` are catalog version 1. The rest are proposed for version 2. */

function Block({ title, kind, className, children }) {
  return (
    <section className={cx("ag-block", `ag-block-${kind}`, className)}>
      {title ? <h3 className="ag-block-title">{title}</h3> : null}
      {children}
    </section>
  );
}

export function SummaryBlock({ title, text, className }) {
  return (
    <Block title={title} kind="summary" className={className}>
      <p className="ag-block-text">{text}</p>
    </Block>
  );
}

export function ChecklistBlock({ title, items = [], checked, onToggle, renderItem, className }) {
  const interactive = Array.isArray(checked);
  return (
    <Block title={title} kind="checklist" className={className}>
      <ul className={cx("ag-checklist", interactive && "ag-checklist-live")}>
        {items.map((item, index) => (
          <li key={`${item}:${index}`}>
            {renderItem ? (
              renderItem(item, index)
            ) : interactive ? (
              <label className="ag-choice">
                <input type="checkbox" className="ag-check" checked={!!checked[index]} onChange={() => onToggle && onToggle(index, !checked[index])} />
                <span className={checked[index] ? "ag-done" : undefined}>{item}</span>
              </label>
            ) : (
              item
            )}
          </li>
        ))}
      </ul>
    </Block>
  );
}

const deltaTone = { up: "success", down: "destructive", flat: "neutral" };
const deltaWord = { up: "Sube", down: "Baja", flat: "Sin cambio" };

export function StatBlock({ title, stats = [], className }) {
  return (
    <Block title={title} kind="stat" className={className}>
      <dl className="ag-stats">
        {stats.map((stat) => (
          <div key={stat.label} className="ag-stat">
            <dt className="ag-label">{stat.label}</dt>
            <dd>
              <span className="ag-stat-value">{stat.value}</span>
              {stat.delta ? (
                <span className={cx("ag-delta", deltaTone[stat.trend] !== "neutral" && deltaTone[stat.trend] && `ag-delta-${deltaTone[stat.trend]}`)}>
                  <span className="ag-sr">{deltaWord[stat.trend] || ""} </span>
                  {stat.trend === "up" ? "↑ " : stat.trend === "down" ? "↓ " : ""}
                  {stat.delta}
                </span>
              ) : null}
            </dd>
          </div>
        ))}
      </dl>
    </Block>
  );
}

export function TableBlock({ title, columns = [], rows = [], caption, className }) {
  return (
    <Block title={title} kind="table" className={className}>
      <div className="ag-table-scroll" tabIndex={0} role="region" aria-label={title}>
        <table className="ag-table">
          {caption ? <caption>{caption}</caption> : null}
          <thead>
            <tr>
              {columns.map((column) => (
                <th key={column} scope="col">{column}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, r) => (
              <tr key={r}>
                {row.map((cell, c) => (c === 0 ? <th key={c} scope="row">{cell}</th> : <td key={c}>{cell}</td>))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Block>
  );
}

export function ChartBlock({ title, kind = "bar", data = [], unit = "", className }) {
  const max = Math.max(1, ...data.map((d) => d.value));
  if (kind === "line") {
    // Points sit at the centre of equal columns, so the HTML labels under them line up at any width.
    const n = Math.max(1, data.length);
    const x = (i) => ((i + 0.5) / n) * 100;
    const y = (v) => 92 - (v / max) * 80;
    return (
      <Block title={title} kind="chart" className={className}>
        <figure className="ag-chart">
          <div className="ag-chart-plot" role="img" aria-label={`${title}: ${data.map((d) => `${d.label} ${d.value}${unit}`).join(", ")}`}>
            <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
              <line x1="0" x2="100" y1="96" y2="96" className="ag-chart-axis" />
              <polyline points={data.map((d, i) => `${x(i)},${y(d.value)}`).join(" ")} className="ag-chart-line" />
            </svg>
            {data.map((d, i) => (
              <span key={d.label} className="ag-chart-dot" style={{ left: `${x(i)}%`, top: `${y(d.value)}%` }} />
            ))}
          </div>
          <figcaption className="ag-chart-labels">
            {data.map((d) => (
              <span key={d.label}>
                {d.label}
                <strong>{d.value}{unit}</strong>
              </span>
            ))}
          </figcaption>
        </figure>
      </Block>
    );
  }
  return (
    <Block title={title} kind="chart" className={className}>
      <ul className="ag-bars">
        {data.map((d) => (
          <li key={d.label}>
            <span className="ag-bar-label">{d.label}</span>
            <span className="ag-bar-track">
              <span className="ag-bar" style={{ width: `${(d.value / max) * 100}%` }} />
            </span>
            <span className="ag-bar-value">{d.value}{unit}</span>
          </li>
        ))}
      </ul>
    </Block>
  );
}

const stepsIcon = { done: "circle-check", current: "circle-dot", todo: "circle" };
const stepsWord = { done: "Hecho", current: "En curso", todo: "Pendiente" };

export function StepsBlock({ title, steps = [], className }) {
  return (
    <Block title={title} kind="steps" className={className}>
      <ol className="ag-steps">
        {steps.map((step, index) => (
          <li key={index} className={`ag-step ag-step-${step.status === "done" ? "complete" : step.status === "current" ? "active" : "pending"}`}>
            <Icon name={stepsIcon[step.status] || "circle"} label={stepsWord[step.status] || "Pendiente"} />
            <div>
              <p className="ag-step-label">{step.title}</p>
              {step.text ? <p className="ag-hint">{step.text}</p> : null}
            </div>
          </li>
        ))}
      </ol>
    </Block>
  );
}

/** The one block that answers back. It never runs an action: it hands the chosen ids to the host, which sends them as the next user message. */
export function ChoiceBlock({ title, text, options = [], multiple = false, submitLabel = "Enviar respuesta", answered, onSubmit, className }) {
  const [picked, setPicked] = useState(answered || []);
  const name = useId();
  const locked = Array.isArray(answered);
  const toggle = (id) => {
    if (locked) return;
    if (!multiple) setPicked([id]);
    else setPicked(picked.indexOf(id) >= 0 ? picked.filter((p) => p !== id) : picked.concat(id));
  };
  return (
    <Block title={title} kind="choice" className={className}>
      {text ? <p className="ag-block-text">{text}</p> : null}
      <fieldset className="ag-options" disabled={locked}>
        <legend className="ag-sr">{title}</legend>
        {options.map((option) => (
          <label key={option.id} className="ag-option" data-checked={picked.indexOf(option.id) >= 0 || undefined}>
            <input
              type={multiple ? "checkbox" : "radio"}
              className={multiple ? "ag-check" : "ag-radio"}
              name={name}
              checked={picked.indexOf(option.id) >= 0}
              onChange={() => toggle(option.id)}
            />
            <span className="ag-choice-text">
              <span>{option.label}</span>
              {option.description ? <span className="ag-hint">{option.description}</span> : null}
            </span>
          </label>
        ))}
      </fieldset>
      {locked ? (
        <p className="ag-hint" role="status">Respuesta enviada.</p>
      ) : (
        <Button variant="default" size="sm" aria-disabled={!picked.length || undefined} onClick={() => picked.length && onSubmit && onSubmit(picked)}>
          {submitLabel}
        </Button>
      )}
    </Block>
  );
}

const renderers = {
  summary: SummaryBlock,
  checklist: ChecklistBlock,
  stat: StatBlock,
  table: TableBlock,
  chart: ChartBlock,
  steps: StepsBlock,
  choice: ChoiceBlock,
};

/** Renders a validated UiSurface payload. Validate with the catalog schema first: this component trusts its input's shape, and shows the Shell's fallback line for anything it does not know. */
export function UiSurface({ surface, checklistItem, onChoice, className }) {
  const blocks = surface && Array.isArray(surface.blocks) ? surface.blocks : null;
  if (!blocks || blocks.some((block) => !renderers[block.kind])) {
    return <p className="ag-muted" role="status">No se pudo mostrar la vista generada.</p>;
  }
  return (
    <div className={cx("ag-surface", className)}>
      {blocks.map((block, index) => {
        const { kind, ...props } = block;
        const Component = renderers[kind];
        if (kind === "checklist") return <Component key={index} {...props} renderItem={checklistItem} />;
        if (kind === "choice") return <Component key={index} {...props} onSubmit={(ids) => onChoice && onChoice(block, ids)} />;
        return <Component key={index} {...props} />;
      })}
    </div>
  );
}
