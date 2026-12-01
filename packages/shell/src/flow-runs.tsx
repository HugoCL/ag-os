import { type ReactNode, useEffect, useState } from "react";
import type { FlowStepView } from "../../protocol/src/store-api.ts";
import { type RunDetail, type RunRow, request } from "./flow-api.ts";
import { nextPoll } from "./flow-editing.ts";
import {
  type FlowApp,
  type FlowNode,
  type FlowSpec,
  kinds,
  nodeSummary,
  runIsOpen,
  runStates,
  type StateInfo,
  stateOf,
  stepStates,
  triggerLabels,
} from "./flow-model.ts";
import { Alert, Badge, Button, Icon } from "./ui";

const when = new Intl.DateTimeFormat("es", { dateStyle: "medium", timeStyle: "short" });
const clock = new Intl.DateTimeFormat("es", { timeStyle: "short" });

export function StateBadge({ info }: { info: StateInfo }) {
  return (
    <Badge tone={info.tone} icon={info.icon} className="flow-state">
      {info.label}
    </Badge>
  );
}

/** The run history of one flow, and the run the owner opened. */
export function FlowRuns({
  flowId,
  apps,
  open,
  onOpen,
  version,
  onChanged,
}: {
  flowId: string;
  apps: FlowApp[];
  open: string | undefined;
  onOpen: (runId: string | undefined) => void;
  version: number;
  onChanged: () => void;
}) {
  const [runs, setRuns] = useState<RunRow[] | "failed">();
  const [reloads, setReloads] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `version` and `reloads` ask for a fresh list.
  useEffect(() => {
    let cancelled = false;
    void request<{ runs: RunRow[] }>(`/shell/api/flows/${flowId}/runs`).then((result) => {
      if (!cancelled) setRuns(result.ok ? result.data.runs : "failed");
    });
    return () => {
      cancelled = true;
    };
  }, [flowId, version, reloads]);

  return (
    <div className="flow-runs">
      <div className="flow-runs-head">
        <h3>Historial</h3>
        <Button variant="ghost" size="sm" icon="refresh-cw" onClick={() => setReloads((value) => value + 1)}>
          Actualizar
        </Button>
      </div>
      {runs === "failed" ? (
        <Alert tone="destructive">No se pudo cargar el historial.</Alert>
      ) : !runs ? (
        <p role="status" className="ag-hint">
          Cargando ejecuciones…
        </p>
      ) : runs.length === 0 ? (
        <p className="ag-hint">Este flujo aún no tiene ejecuciones.</p>
      ) : (
        <ol className="flow-run-rows">
          {runs.map((run) => (
            <li key={run.id}>
              <button
                type="button"
                className="flow-run-row"
                aria-expanded={open === run.id}
                onClick={() => onOpen(open === run.id ? undefined : run.id)}
              >
                <span className="flow-run-trigger">
                  <Icon name={run.trigger ? kinds[run.trigger as FlowNode["kind"]].icon : "play"} size={14} />
                  {triggerLabels[run.trigger ?? ""] ?? "Disparador"}
                </span>
                <StateBadge info={stateOf(runStates, run.state)} />
                <time dateTime={run.createdAt} className="ag-hint">
                  {when.format(new Date(run.createdAt))}
                </time>
                <span className="ag-hint flow-run-version">v{run.version}</span>
              </button>
              {open === run.id ? <RunView runId={run.id} apps={apps} onChanged={onChanged} /> : null}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function stepTitle(spec: FlowSpec, nodeId: string): { node: FlowNode | undefined; title: string } {
  const node = spec.nodes.find((item) => item.id === nodeId);
  return { node, title: node ? `${kinds[node.kind].label} · ${node.id}` : nodeId };
}

/** One run, step by step. It reloads while the run can still change. */
function RunView({ runId, apps, onChanged }: { runId: string; apps: FlowApp[]; onChanged: () => void }) {
  const [detail, setDetail] = useState<RunDetail | "failed">();
  const [acting, setActing] = useState<string>();
  const [error, setError] = useState<string>();
  // A failed refresh: "retrying" while it backs off, "gone" once the kernel refuses the run.
  const [trouble, setTrouble] = useState<"retrying" | "gone">();
  const state = detail && detail !== "failed" ? detail.run.state : undefined;

  useEffect(() => {
    if (state !== undefined && !runIsOpen(state)) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    const load = async () => {
      const result = await request<RunDetail>(`/shell/api/flow-runs/${runId}`, "GET", undefined, controller.signal);
      if (controller.signal.aborted) return;
      const next = nextPoll(
        result.ok ? { ok: true, state: result.data.run.state } : { ok: false, status: result.status },
        failures,
      );
      if (result.ok) setDetail(result.data);
      else if (!next) setDetail((current) => current ?? "failed");
      setTrouble(result.ok ? undefined : next ? "retrying" : "gone");
      if (!next) return;
      failures = next.failures;
      timer = setTimeout(load, next.delay);
    };
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [runId, state]);

  if (detail === "failed") return <Alert tone="destructive">No se pudo cargar la ejecución.</Alert>;
  if (!detail) {
    return (
      <p role="status" className="ag-hint">
        {trouble === "retrying" ? "No se pudo cargar la ejecución. Reintentando…" : "Cargando la ejecución…"}
      </p>
    );
  }

  async function act(key: string, path: string) {
    setActing(key);
    setError(undefined);
    const result = await request<RunDetail>(`/shell/api/flow-runs/${runId}/${path}`, "POST");
    setActing(undefined);
    if (result.ok) {
      setDetail(result.data);
      onChanged();
    } else setError(result.error ?? "No se pudo completar la acción.");
  }

  const { run, spec } = detail;
  return (
    <section className="flow-run" aria-label="Pasos de la ejecución">
      {error ? <Alert tone="destructive">{error}</Alert> : null}
      {trouble ? (
        <p className="ag-hint" role="status">
          {trouble === "retrying"
            ? "No se pudo actualizar la ejecución. Reintentando…"
            : "La ejecución ya no se puede actualizar."}
        </p>
      ) : null}
      <ol className="flow-steps">
        {run.steps.map((step) => (
          <StepRow
            key={step.id}
            step={step}
            spec={spec}
            apps={apps}
            acting={acting}
            onAct={(key, path) => void act(key, path)}
          />
        ))}
      </ol>
    </section>
  );
}

function StepRow({
  step,
  spec,
  apps,
  acting,
  onAct,
}: {
  step: FlowStepView;
  spec: FlowSpec;
  apps: FlowApp[];
  acting: string | undefined;
  onAct: (key: string, path: string) => void;
}) {
  const { node, title } = stepTitle(spec, step.nodeId);
  const info = stateOf(stepStates, step.state);
  const awaitingApproval = node?.kind === "approval" && step.state === "waiting";
  let body: ReactNode = null;
  if (awaitingApproval) {
    body = (
      <div className="flow-step-actions">
        <Button
          icon="check"
          loading={acting === `approve-${step.id}`}
          onClick={() => onAct(`approve-${step.id}`, `steps/${step.id}/approve`)}
        >
          Aprobar
        </Button>
        <Button
          variant="outline"
          icon="x"
          loading={acting === `deny-${step.id}`}
          onClick={() => onAct(`deny-${step.id}`, `steps/${step.id}/deny`)}
        >
          Rechazar
        </Button>
      </div>
    );
  } else if (step.state === "unknown") {
    body = (
      <Alert
        tone="warning"
        action={
          <div className="flow-step-actions">
            <Button size="sm" icon="rotate-ccw" loading={acting === "retry"} onClick={() => onAct("retry", "retry")}>
              Reintentar
            </Button>
            <Button size="sm" variant="outline" loading={acting === "drop"} onClick={() => onAct("drop", "drop")}>
              Descartar
            </Button>
          </div>
        }
      >
        Este paso pudo haberse aplicado. Reintentarlo puede repetir su efecto.
      </Alert>
    );
  }
  return (
    <li className="flow-step" data-state={step.state}>
      <div className="flow-step-head">
        <span className="flow-step-title">
          {node ? <Icon name={kinds[node.kind].icon} size={14} /> : null}
          {title}
        </span>
        <StateBadge info={info} />
      </div>
      {node ? <p className="ag-hint">{nodeSummary(node, apps)}</p> : null}
      {step.until ? <p className="ag-hint">Termina a las {clock.format(new Date(step.until))}.</p> : null}
      {step.decision ? (
        <p className="ag-hint">{step.decision === "approved" ? "Lo aprobaste." : "Lo rechazaste."}</p>
      ) : null}
      {step.error ? (
        <p className="ag-error">
          <Icon name="circle-alert" size={14} />
          {step.error}
        </p>
      ) : null}
      {step.output !== null && node?.kind !== "trigger.manual" ? (
        <details className="flow-output">
          <summary>Salida</summary>
          <pre>{JSON.stringify(step.output, null, 2)}</pre>
        </details>
      ) : null}
      {body}
    </li>
  );
}
