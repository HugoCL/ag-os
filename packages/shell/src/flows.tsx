import { type KeyboardEvent, type PointerEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { FlowInfo } from "../../protocol/src/store-api.ts";
import { type Detail, type RunDetail, request } from "./flow-api.ts";
import {
  addNode,
  blame,
  type Canvas,
  edgeLabel,
  emptySpec,
  type FlowApp,
  type FlowNode,
  isTriggerKind,
  keyMove,
  kinds,
  moveNode,
  NODE_HEIGHT,
  NODE_WIDTH,
  nodeSummary,
  PADDING,
  type Point,
  parseLayout,
  placeNodes,
  type StateInfo,
  serializeLayout,
  stepKinds,
} from "./flow-model.ts";
import { FlowRuns, StateBadge } from "./flow-runs.tsx";
import { NodePanel } from "./flow-settings.tsx";
import { Alert, Button, Dialog, Field, Icon, Input, Tabs } from "./ui";
import "./flows.css";

const layoutKey = (flowId: string) => `ag-os.flow-layout.${flowId}`;

function savedLayout(flowId: string): Canvas["positions"] | undefined {
  try {
    const raw = localStorage.getItem(layoutKey(flowId));
    return raw ? parseLayout(raw) : undefined;
  } catch {
    return undefined;
  }
}

function saveLayout(flowId: string, positions: Canvas["positions"]) {
  try {
    localStorage.setItem(layoutKey(flowId), serializeLayout(positions));
  } catch {}
}
const enabledInfo = (enabled: boolean): StateInfo =>
  enabled
    ? { label: "Activo", icon: "circle-check", tone: "success" }
    : { label: "Inactivo", icon: "circle-dot", tone: "neutral" };

/** The flows of one workspace and the way to start a new one. */
export function FlowList({ workspaceId, onOpen }: { workspaceId: string | null; onOpen: (flowId: string) => void }) {
  const [flows, setFlows] = useState<FlowInfo[] | "failed">();
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [nameError, setNameError] = useState<string>();
  const [pending, setPending] = useState(false);
  const query = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";

  useEffect(() => {
    let cancelled = false;
    void request<{ flows: FlowInfo[] }>(`/shell/api/flows${query}`).then((result) => {
      if (!cancelled) setFlows(result.ok ? result.data.flows : "failed");
    });
    return () => {
      cancelled = true;
    };
  }, [query]);

  async function create() {
    if (!name.trim()) {
      setNameError("Escribe un nombre para el flujo.");
      return;
    }
    if (!workspaceId) return;
    setPending(true);
    const result = await request<Detail>("/shell/api/flows", "POST", {
      workspaceId,
      name: name.trim(),
      spec: emptySpec(),
    });
    setPending(false);
    if (result.ok) onOpen(result.data.flow.id);
    else setNameError(result.error ?? "No se pudo crear el flujo.");
  }

  return (
    <section className="flows" aria-labelledby="flows-heading">
      <header className="flows-header">
        <div>
          <h2 id="flows-heading">Flujos</h2>
          <p className="ag-hint">
            Encadena tus apps: un disparador inicia el flujo y cada paso llama a una app, decide, espera o te pide una
            aprobación.
          </p>
        </div>
        <Button icon="plus" onClick={() => setCreating(true)} disabled={!workspaceId}>
          Nuevo flujo
        </Button>
      </header>
      {flows === "failed" ? (
        <Alert tone="destructive">No se pudieron cargar los flujos.</Alert>
      ) : !flows ? (
        <p role="status" className="ag-hint">
          Cargando flujos…
        </p>
      ) : flows.length === 0 ? (
        <p className="flows-empty ag-hint">Aún no tienes flujos en este workspace.</p>
      ) : (
        <ul className="flow-rows">
          {flows.map((flow) => (
            <li key={flow.id}>
              <a
                className="flow-row"
                href={`/shell/flows/${flow.id}`}
                onClick={(event) => {
                  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                  event.preventDefault();
                  onOpen(flow.id);
                }}
              >
                <span className="flow-row-name">{flow.name}</span>
                <span className="flow-row-meta">
                  <StateBadge info={enabledInfo(flow.enabled)} />
                  <span className="ag-hint">Versión {flow.version}</span>
                </span>
              </a>
            </li>
          ))}
        </ul>
      )}
      <Dialog
        open={creating}
        onOpenChange={setCreating}
        title="Nuevo flujo"
        description="Empieza con un disparador manual. Luego añade los pasos en el lienzo."
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setCreating(false)}>
              Cancelar
            </Button>
            <Button loading={pending} onClick={() => void create()}>
              Crear flujo
            </Button>
          </>
        }
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
          <Field label="Nombre" error={nameError}>
            <Input
              value={name}
              maxLength={256}
              onChange={(event) => {
                setName(event.target.value);
                setNameError(undefined);
              }}
            />
          </Field>
        </form>
      </Dialog>
    </section>
  );
}

/** One flow: its canvas and its runs. */
export function FlowEditor({ flowId, onBack }: { flowId: string; onBack: () => void }) {
  const [detail, setDetail] = useState<Detail | "failed" | "missing">();
  const [apps, setApps] = useState<FlowApp[]>([]);
  const [canvas, setCanvas] = useState<Canvas>();
  const [saved, setSaved] = useState("");
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(new Map());
  const [flowError, setFlowError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [busy, setBusy] = useState<"save" | "enable" | "disable" | "run">();
  const [tab, setTab] = useState("canvas");
  const [openRun, setOpenRun] = useState<string>();
  const [runsVersion, setRunsVersion] = useState(0);

  const adopt = useCallback(
    (next: Detail) => {
      setDetail(next);
      setSaved(JSON.stringify(next.spec));
      setCanvas((current) => ({
        spec: next.spec,
        positions: placeNodes(next.spec, current?.positions ?? savedLayout(flowId)),
      }));
    },
    [flowId],
  );

  useEffect(() => {
    let cancelled = false;
    void request<Detail>(`/shell/api/flows/${flowId}`).then(async (result) => {
      if (cancelled) return;
      if (!result.ok) {
        setDetail(result.status === 404 ? "missing" : "failed");
        return;
      }
      adopt(result.data);
      const listing = await request<{ apps: FlowApp[] }>(
        `/shell/api/flows?workspaceId=${encodeURIComponent(result.data.flow.workspaceId)}`,
      );
      if (!cancelled && listing.ok) setApps(listing.data.apps);
    });
    return () => {
      cancelled = true;
    };
  }, [flowId, adopt]);

  useEffect(() => {
    if (canvas) saveLayout(flowId, canvas.positions);
  }, [flowId, canvas]);

  const unsaved = canvas !== undefined && JSON.stringify(canvas.spec) !== saved;
  useEffect(() => {
    if (!unsaved) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [unsaved]);

  if (detail === "missing" || detail === "failed") {
    return (
      <section className="flows" aria-label="Flujo">
        <Alert tone="destructive" action={<Button onClick={onBack}>Volver a Flujos</Button>}>
          {detail === "missing" ? "Ese flujo no está disponible." : "No se pudo cargar el flujo."}
        </Alert>
      </section>
    );
  }
  if (!detail || !canvas) {
    return (
      <p role="status" className="ag-hint">
        Cargando flujo…
      </p>
    );
  }

  const { flow } = detail;
  const dirty = unsaved;
  const trigger = canvas.spec.nodes.find((node) => isTriggerKind(node.kind));
  const staleVersion = flow.enabled && detail.latest > flow.version;

  function change(next: Canvas, touched?: string) {
    setCanvas(next);
    setNotice(undefined);
    if (touched && errors.has(touched)) {
      const rest = new Map(errors);
      rest.delete(touched);
      setErrors(rest);
    }
  }

  async function save() {
    if (!canvas) return;
    setBusy("save");
    setFlowError(undefined);
    const result = await request<Detail>(`/shell/api/flows/${flowId}`, "PATCH", { spec: canvas.spec });
    setBusy(undefined);
    if (result.ok) {
      adopt(result.data);
      setErrors(new Map());
      setNotice(`Guardado como versión ${result.data.latest}.`);
      return;
    }
    const message = result.error ?? "No se pudo guardar el flujo.";
    const nodes = blame(canvas.spec, message, new Set(apps.map(({ id }) => id)));
    setErrors(new Map(nodes.map((id) => [id, message])));
    setFlowError(nodes.length ? "El flujo no se guardó. Revisa los pasos marcados." : message);
  }

  async function toggle(action: "enable" | "disable") {
    setBusy(action);
    setFlowError(undefined);
    const result = await request<Detail>(`/shell/api/flows/${flowId}/${action}`, "POST");
    setBusy(undefined);
    if (result.ok) {
      setDetail(result.data);
      setNotice(action === "enable" ? `Activo con la versión ${result.data.flow.version}.` : "Flujo desactivado.");
    } else setFlowError(result.error ?? "No se pudo cambiar el flujo.");
  }

  async function run() {
    setBusy("run");
    setFlowError(undefined);
    const result = await request<RunDetail>(`/shell/api/flows/${flowId}/run`, "POST");
    setBusy(undefined);
    if (!result.ok) {
      setFlowError(result.error ?? "No se pudo ejecutar el flujo.");
      return;
    }
    setOpenRun(result.data.run.id);
    setRunsVersion((value) => value + 1);
    setTab("runs");
  }

  return (
    <section className="flows flow-editor" aria-labelledby="flow-heading">
      <header className="flows-header">
        <div className="flow-title">
          <a
            className="flow-back"
            href="/shell/flows"
            onClick={(event) => {
              if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              onBack();
            }}
          >
            <Icon name="chevron-right" size={14} className="flow-back-icon" />
            Flujos
          </a>
          <h2 id="flow-heading">{flow.name}</h2>
          <p className="flow-meta">
            <StateBadge info={enabledInfo(flow.enabled)} />
            <span className="ag-hint">
              {flow.enabled ? `Usa la versión ${flow.version}` : `Versión ${detail.latest}`}
              {dirty ? " · Cambios sin guardar" : ""}
            </span>
          </p>
        </div>
        <div className="flow-actions">
          <Button
            variant={dirty ? "default" : "outline"}
            loading={busy === "save"}
            disabled={!dirty}
            onClick={() => void save()}
          >
            Guardar
          </Button>
          {flow.enabled ? (
            <Button variant="outline" loading={busy === "disable"} onClick={() => void toggle("disable")}>
              Desactivar
            </Button>
          ) : (
            <Button variant="outline" loading={busy === "enable"} onClick={() => void toggle("enable")}>
              Activar
            </Button>
          )}
          {trigger?.kind === "trigger.manual" ? (
            <Button
              variant="outline"
              icon="play"
              loading={busy === "run"}
              aria-disabled={!flow.enabled || undefined}
              title={flow.enabled ? undefined : "Activa el flujo para ejecutarlo."}
              onClick={() => void run()}
            >
              Ejecutar
            </Button>
          ) : null}
        </div>
      </header>
      {flowError ? <Alert tone="destructive">{flowError}</Alert> : null}
      {notice ? (
        <p className="ag-hint flow-notice" role="status">
          {notice}
        </p>
      ) : null}
      {staleVersion ? (
        <Alert
          tone="warning"
          action={
            <Button size="sm" variant="outline" onClick={() => void toggle("enable")}>
              Activar la versión {detail.latest}
            </Button>
          }
        >
          El flujo activo usa la versión {flow.version}. Los cambios guardados en la versión {detail.latest} se usan
          cuando la actives.
        </Alert>
      ) : null}
      {!flow.enabled && trigger?.kind === "trigger.manual" ? (
        <p className="ag-hint">Activa el flujo para ejecutarlo.</p>
      ) : null}
      <Tabs
        label="Vista del flujo"
        value={tab}
        onValueChange={setTab}
        items={[
          {
            value: "canvas",
            label: "Lienzo",
            content: <FlowCanvas canvas={canvas} apps={apps} errors={errors} onChange={change} />,
          },
          {
            value: "runs",
            label: "Ejecuciones",
            content: (
              <FlowRuns
                flowId={flowId}
                apps={apps}
                open={openRun}
                onOpen={setOpenRun}
                version={runsVersion}
                onChanged={() => setRunsVersion((value) => value + 1)}
              />
            ),
          },
        ]}
      />
    </section>
  );
}

const edgePath = (from: Point, to: Point) => {
  const start = { x: from.x + NODE_WIDTH / 2, y: from.y + NODE_HEIGHT };
  const end = { x: to.x + NODE_WIDTH / 2, y: to.y };
  const bend = Math.max(32, Math.abs(end.y - start.y) / 2);
  return {
    d: `M ${start.x} ${start.y} C ${start.x} ${start.y + bend}, ${end.x} ${end.y - bend}, ${end.x} ${end.y - 2}`,
    mid: { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 },
  };
};

const ERROR_HEIGHT = 44;

/** The SVG canvas. Each node is a focusable control: arrows move it, Enter opens its settings. */
export function FlowCanvas({
  canvas,
  apps,
  errors,
  onChange,
}: {
  canvas: Canvas;
  apps: FlowApp[];
  errors: ReadonlyMap<string, string>;
  onChange: (next: Canvas, touched?: string) => void;
}) {
  const [selected, setSelected] = useState<string>();
  // The sheet keeps its state through a rename, so it is keyed by each opening and not by the node's id.
  const [editing, setEditing] = useState<{ id: string; opened: number }>();
  const [focusId, setFocusId] = useState<string>();
  const [announce, setAnnounce] = useState("");
  const nodes = useRef(new Map<string, SVGGElement>());
  const drag = useRef<{ id: string; start: Point; origin: Point; moved: boolean }>(undefined);
  const hintId = useId();
  const markerId = useId();

  useEffect(() => {
    if (focusId === undefined) return;
    nodes.current.get(focusId)?.focus();
    setFocusId(undefined);
  }, [focusId]);

  const bounds = useMemo(() => {
    const points = [...canvas.positions.values()];
    return {
      width: Math.max(...points.map((point) => point.x + NODE_WIDTH), NODE_WIDTH) + PADDING,
      height: Math.max(...points.map((point) => point.y + NODE_HEIGHT), NODE_HEIGHT) + PADDING + ERROR_HEIGHT,
    };
  }, [canvas.positions]);

  const add = (kind: FlowNode["kind"]) => {
    const after = canvas.spec.nodes.some((node) => node.id === selected) ? selected : canvas.spec.nodes.at(-1)?.id;
    const result = addNode(canvas, kind, after);
    onChange(result.canvas);
    setSelected(result.id);
    setFocusId(result.id);
    setAnnounce(`${kinds[kind].label} añadido como ${result.id}.`);
  };

  const keyDown = (id: string) => (event: KeyboardEvent<SVGGElement>) => {
    const by = keyMove(event.key, event.shiftKey);
    if (by) {
      event.preventDefault();
      onChange(moveNode(canvas, id, by));
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      setSelected(id);
      setEditing({ id, opened: Date.now() });
    }
  };

  const pointerDown = (id: string) => (event: PointerEvent<SVGGElement>) => {
    if (event.button !== 0) return;
    const origin = canvas.positions.get(id);
    if (!origin) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { id, start: { x: event.clientX, y: event.clientY }, origin, moved: false };
  };
  const pointerMove = (event: PointerEvent<SVGGElement>) => {
    const current = drag.current;
    if (!current) return;
    const dx = event.clientX - current.start.x;
    const dy = event.clientY - current.start.y;
    if (!current.moved && Math.hypot(dx, dy) < 4) return;
    current.moved = true;
    const at = canvas.positions.get(current.id) ?? current.origin;
    onChange(moveNode(canvas, current.id, { x: current.origin.x + dx - at.x, y: current.origin.y + dy - at.y }));
  };
  const pointerUp = (id: string) => () => {
    const current = drag.current;
    drag.current = undefined;
    setSelected(id);
    if (current && !current.moved) setEditing({ id, opened: Date.now() });
  };

  const editingNode = canvas.spec.nodes.find((node) => node.id === editing?.id);

  return (
    <div className="flow-canvas-view">
      <div className="flow-toolbar" role="toolbar" aria-label="Añadir un paso">
        {stepKinds.map((kind) => (
          <Button key={kind} variant="outline" size="sm" icon={kinds[kind].icon} onClick={() => add(kind)}>
            {kinds[kind].label}
          </Button>
        ))}
      </div>
      <p className="ag-hint" id={hintId}>
        Tab recorre los pasos. Las flechas mueven el paso enfocado, y con Mayús lo mueven más lejos. Enter abre sus
        ajustes. Un paso nuevo va después del paso seleccionado.
      </p>
      <p className="ag-sr" role="status">
        {announce}
      </p>
      <div className="flow-canvas">
        {/* biome-ignore lint/a11y/useSemanticElements: an <svg> cannot be a <fieldset>; the group names the canvas for its nodes. */}
        <svg
          width={bounds.width}
          height={bounds.height}
          viewBox={`0 0 ${bounds.width} ${bounds.height}`}
          role="group"
          aria-label="Lienzo del flujo"
          aria-describedby={hintId}
        >
          <defs>
            <marker id={markerId} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto">
              <path d="M 0 0 L 10 5 L 0 10 z" className="flow-arrow" />
            </marker>
          </defs>
          {canvas.spec.edges.map((edge) => {
            const from = canvas.positions.get(edge.from);
            const to = canvas.positions.get(edge.to);
            if (!from || !to) return null;
            const { d, mid } = edgePath(from, to);
            const label = edgeLabel(canvas.spec, edge.from, edge.to);
            return (
              // The settings sheet lists each node's next steps, so the drawn edges stay out of the accessibility tree.
              // biome-ignore lint/a11y/noAriaHiddenOnFocusable: an edge has no tab stop; Biome reads every <g> as focusable.
              <g key={`${edge.from}->${edge.to}`} className="flow-edge" aria-hidden="true">
                <path d={d} markerEnd={`url(#${markerId})`} />
                {label ? (
                  <foreignObject x={mid.x - 60} y={mid.y - 12} width={120} height={24}>
                    <div className="flow-edge-label">
                      <span>{label}</span>
                    </div>
                  </foreignObject>
                ) : null}
              </g>
            );
          })}
          {canvas.spec.nodes.map((node) => {
            const at = canvas.positions.get(node.id);
            if (!at) return null;
            const info = kinds[node.kind];
            const error = errors.get(node.id);
            const errorId = `${hintId}-${node.id}-error`;
            return (
              // biome-ignore lint/a11y/useSemanticElements: an SVG node cannot be a <button>; the role, the tab stop, and the keys make it one.
              <g
                key={node.id}
                ref={(element) => {
                  if (element) nodes.current.set(node.id, element);
                  else nodes.current.delete(node.id);
                }}
                className="flow-node"
                data-selected={selected === node.id || undefined}
                data-invalid={error ? true : undefined}
                transform={`translate(${at.x} ${at.y})`}
                role="button"
                tabIndex={0}
                aria-label={`${info.label}: ${node.id}. ${nodeSummary(node, apps)}`}
                aria-describedby={error ? errorId : undefined}
                aria-roledescription="paso movible"
                onKeyDown={keyDown(node.id)}
                onFocus={() => setSelected(node.id)}
                onPointerDown={pointerDown(node.id)}
                onPointerMove={pointerMove}
                onPointerUp={pointerUp(node.id)}
              >
                <rect width={NODE_WIDTH} height={NODE_HEIGHT} rx={10} className="flow-node-box" />
                <foreignObject width={NODE_WIDTH} height={NODE_HEIGHT}>
                  <div className="flow-node-body">
                    <span className="flow-node-icon">
                      <Icon name={info.icon} size={16} />
                    </span>
                    <span className="flow-node-text">
                      <span className="flow-node-kind">{info.label}</span>
                      <span className="flow-node-id" translate="no">
                        {node.id}
                      </span>
                      <span className="flow-node-summary">{nodeSummary(node, apps)}</span>
                    </span>
                    {error ? (
                      <span className="flow-node-flag">
                        <Icon name="circle-alert" size={16} label="Con error" />
                      </span>
                    ) : null}
                  </div>
                </foreignObject>
                {error ? (
                  <foreignObject y={NODE_HEIGHT + 4} width={NODE_WIDTH} height={ERROR_HEIGHT - 4}>
                    <p className="ag-error flow-node-error" id={errorId}>
                      <Icon name="circle-alert" size={14} />
                      {error}
                    </p>
                  </foreignObject>
                ) : null}
              </g>
            );
          })}
        </svg>
      </div>
      {editingNode ? (
        <NodePanel
          key={editing?.opened}
          canvas={canvas}
          node={editingNode}
          apps={apps}
          error={errors.get(editingNode.id)}
          onChange={onChange}
          onRenamed={(id) => {
            setEditing((current) => current && { ...current, id });
            setSelected(id);
          }}
          onRemoved={() => setSelected(undefined)}
          onClose={(focus) => {
            setEditing(undefined);
            if (focus) setFocusId(focus);
          }}
        />
      ) : null}
    </div>
  );
}
