import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import type { FlowInfo, FlowRunSummary, FlowRunView, FlowStepView } from "../../protocol/src/store-api.ts";
import {
  addNode,
  ancestors,
  blame,
  type Canvas,
  comparisons,
  connect,
  constantDraft,
  constantTypes,
  constantValue,
  disconnect,
  edgeLabel,
  emptySpec,
  type FlowApp,
  type FlowArgument,
  type FlowNode,
  type FlowReference,
  type FlowSpec,
  idProblem,
  isTriggerKind,
  type Json,
  keyMove,
  kinds,
  MAX_DELAY,
  MIN_DELAY,
  moveNode,
  NODE_HEIGHT,
  NODE_WIDTH,
  nodeSummary,
  PADDING,
  type Point,
  placeNodes,
  removeNode,
  renameNode,
  replaceNode,
  runIsOpen,
  runStates,
  type StateInfo,
  setTrigger,
  stateOf,
  stepKinds,
  stepStates,
  successors,
  triggerKinds,
  triggerLabels,
} from "./flow-model.ts";
import { Alert, Badge, Button, Dialog, Field, Icon, Input, Select, Tabs } from "./ui";
import "./flows.css";

type Detail = { flow: FlowInfo; version: number; latest: number; spec: FlowSpec; sourced?: boolean };
type Proposal = {
  id: string;
  chatId: string;
  workspaceId: string;
  state: "proposed" | "cancelled" | "confirmed";
  flowId: string | null;
  spec: FlowSpec;
  sourced: boolean;
};
type RunRow = FlowRunSummary & { trigger?: string };
type RunDetail = { run: FlowRunView; spec: FlowSpec };
type Result<T> = { ok: true; data: T } | { ok: false; status: number; error: string | undefined };

const OTHER_METHOD = "\u0000otro";
const POLL_MS = 4_000;
const when = new Intl.DateTimeFormat("es", { dateStyle: "medium", timeStyle: "short" });
const clock = new Intl.DateTimeFormat("es", { timeStyle: "short" });

async function request<T>(path: string, method = "GET", body?: unknown): Promise<Result<T>> {
  try {
    const response = await fetch(
      path,
      body === undefined && method === "GET"
        ? {}
        : { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) },
    );
    if (response.ok) return { ok: true, data: (await response.json()) as T };
    const payload = (await response.json().catch(() => ({}))) as { error?: string };
    return { ok: false, status: response.status, error: payload.error };
  } catch {
    return { ok: false, status: 0, error: undefined };
  }
}

const layoutKey = (flowId: string) => `ag-os.flow-layout.${flowId}`;

function savedLayout(flowId: string): Record<string, Point> | undefined {
  try {
    const raw = localStorage.getItem(layoutKey(flowId));
    return raw ? (JSON.parse(raw) as Record<string, Point>) : undefined;
  } catch {
    return undefined;
  }
}

function saveLayout(flowId: string, positions: Record<string, Point>) {
  try {
    localStorage.setItem(layoutKey(flowId), JSON.stringify(positions));
  } catch {}
}

function StateBadge({ info }: { info: StateInfo }) {
  return (
    <Badge tone={info.tone} icon={info.icon} className="flow-state">
      {info.label}
    </Badge>
  );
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
  const [errors, setErrors] = useState<Record<string, string>>({});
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
    if (touched && errors[touched]) {
      const { [touched]: _, ...rest } = errors;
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
      setErrors({});
      setNotice(`Guardado como versión ${result.data.latest}.`);
      return;
    }
    const message = result.error ?? "No se pudo guardar el flujo.";
    const nodes = blame(canvas.spec, message, new Set(apps.map(({ id }) => id)));
    setErrors(Object.fromEntries(nodes.map((id) => [id, message])));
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
      {detail.sourced && (!flow.enabled || staleVersion) ? (
        <Alert tone="warning">
          Este flujo viene de un chat que leyó fuentes externas. Al activarlo, las apps que llama heredan esas fuentes
          para siempre.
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

const proposalLayout = (proposalId: string) => `proposal-${proposalId}`;

/**
 * A flow that the agent proposed in a chat. The owner changes it on the canvas and confirms it, which creates the flow
 * disabled, or discards it. Nothing here saves a version or runs anything before the confirm.
 */
export function FlowProposalEditor({
  proposalId,
  onConfirmed,
  onBack,
}: {
  proposalId: string;
  onConfirmed: (flowId: string, replace?: boolean) => void;
  onBack: (chatId: string | undefined) => void;
}) {
  const [proposal, setProposal] = useState<Proposal | "failed" | "missing">();
  const [apps, setApps] = useState<FlowApp[]>([]);
  const [canvas, setCanvas] = useState<Canvas>();
  const [name, setName] = useState("Flujo propuesto");
  const [nameError, setNameError] = useState<string>();
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [flowError, setFlowError] = useState<string>();
  const [busy, setBusy] = useState<"confirm" | "cancel">();
  const confirmed = useRef(onConfirmed);
  confirmed.current = onConfirmed;

  useEffect(() => {
    let cancelled = false;
    void request<Proposal>(`/shell/api/flow-proposals/${proposalId}`).then(async (result) => {
      if (cancelled) return;
      if (!result.ok) {
        setProposal(result.status === 404 ? "missing" : "failed");
        return;
      }
      // A confirmed proposal is its flow now, so the address moves there and Back does not return here.
      if (result.data.state === "confirmed" && result.data.flowId) {
        confirmed.current(result.data.flowId, true);
        return;
      }
      setProposal(result.data);
      setCanvas({
        spec: result.data.spec,
        positions: placeNodes(result.data.spec, savedLayout(proposalLayout(proposalId))),
      });
      const listing = await request<{ apps: FlowApp[] }>(
        `/shell/api/flows?workspaceId=${encodeURIComponent(result.data.workspaceId)}`,
      );
      if (!cancelled && listing.ok) setApps(listing.data.apps);
    });
    return () => {
      cancelled = true;
    };
  }, [proposalId]);

  useEffect(() => {
    if (canvas) saveLayout(proposalLayout(proposalId), canvas.positions);
  }, [proposalId, canvas]);

  const edited =
    typeof proposal === "object" &&
    canvas !== undefined &&
    JSON.stringify(canvas.spec) !== JSON.stringify(proposal.spec);
  useEffect(() => {
    if (!edited) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [edited]);

  if (proposal === "missing" || proposal === "failed") {
    return (
      <section className="flows" aria-label="Propuesta de flujo">
        <Alert tone="destructive" action={<Button onClick={() => onBack(undefined)}>Volver a Flujos</Button>}>
          {proposal === "missing" ? "Esa propuesta no está disponible." : "No se pudo cargar la propuesta."}
        </Alert>
      </section>
    );
  }
  if (!proposal || !canvas) {
    return (
      <p role="status" className="ag-hint">
        Cargando propuesta…
      </p>
    );
  }
  const { chatId } = proposal;
  if (proposal.state === "cancelled") {
    return (
      <section className="flows" aria-label="Propuesta de flujo">
        <Alert tone="primary" action={<Button onClick={() => onBack(chatId)}>Volver al chat</Button>}>
          Descartaste esta propuesta.
        </Alert>
      </section>
    );
  }

  function change(next: Canvas, touched?: string) {
    setCanvas(next);
    if (touched && errors[touched]) {
      const { [touched]: _, ...rest } = errors;
      setErrors(rest);
    }
  }

  async function confirm() {
    if (!canvas) return;
    if (!name.trim()) {
      setNameError("Escribe un nombre para el flujo.");
      return;
    }
    setBusy("confirm");
    setFlowError(undefined);
    const result = await request<Detail>(`/shell/api/flow-proposals/${proposalId}/confirm`, "POST", {
      name: name.trim(),
      spec: canvas.spec,
    });
    setBusy(undefined);
    if (result.ok) {
      saveLayout(result.data.flow.id, canvas.positions);
      onConfirmed(result.data.flow.id, true);
      return;
    }
    const message = result.error ?? "No se pudo confirmar el flujo.";
    if (message === "Nombre no válido.") {
      setNameError(message);
      return;
    }
    const nodes = blame(canvas.spec, message, new Set(apps.map(({ id }) => id)));
    setErrors(Object.fromEntries(nodes.map((id) => [id, message])));
    setFlowError(nodes.length ? "El flujo no se creó. Revisa los pasos marcados." : message);
  }

  async function discard() {
    setBusy("cancel");
    setFlowError(undefined);
    const result = await request<Proposal>(`/shell/api/flow-proposals/${proposalId}/cancel`, "POST");
    setBusy(undefined);
    if (result.ok) onBack(chatId);
    else setFlowError(result.error ?? "No se pudo descartar la propuesta.");
  }

  return (
    <section className="flows flow-editor" aria-labelledby="proposal-heading">
      <header className="flows-header">
        <div className="flow-title">
          <a
            className="flow-back"
            href={`/shell/chats/${chatId}`}
            onClick={(event) => {
              if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              onBack(chatId);
            }}
          >
            <Icon name="chevron-right" size={14} className="flow-back-icon" />
            Volver al chat
          </a>
          <h2 id="proposal-heading">Propuesta de flujo</h2>
          <p className="flow-meta">
            <Badge tone="primary" icon="sparkles" className="flow-state">
              Propuesta del agente
            </Badge>
            <span className="ag-hint">Sin confirmar{edited ? " · Con tus cambios" : ""}</span>
          </p>
        </div>
        <div className="flow-actions">
          <Button
            variant="ghost"
            loading={busy === "cancel"}
            disabled={busy === "confirm"}
            onClick={() => void discard()}
          >
            Descartar
          </Button>
          <Button loading={busy === "confirm"} disabled={busy === "cancel"} onClick={() => void confirm()}>
            Confirmar flujo
          </Button>
        </div>
      </header>
      <p className="ag-hint flow-proposal-hint">
        Revisa los pasos y cámbialos en el lienzo si hace falta. Al confirmar, el flujo se crea desactivado: nada se
        ejecuta hasta que lo actives.
      </p>
      {proposal.sourced ? (
        <Alert tone="warning">
          Este chat leyó fuentes externas. El flujo guardará esas fuentes y, cuando lo actives, las apps que llama las
          heredarán para siempre.
        </Alert>
      ) : null}
      {flowError ? <Alert tone="destructive">{flowError}</Alert> : null}
      <form
        className="flow-proposal-name"
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy) void confirm();
        }}
      >
        <Field label="Nombre del flujo" error={nameError}>
          <Input
            value={name}
            name="nombre"
            maxLength={256}
            autoComplete="off"
            onChange={(event) => {
              setName(event.target.value);
              setNameError(undefined);
            }}
          />
        </Field>
      </form>
      <FlowCanvas canvas={canvas} apps={apps} errors={errors} onChange={change} />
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
function FlowCanvas({
  canvas,
  apps,
  errors,
  onChange,
}: {
  canvas: Canvas;
  apps: FlowApp[];
  errors: Record<string, string>;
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
    const points = Object.values(canvas.positions);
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
    const origin = canvas.positions[id];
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
    const at = canvas.positions[current.id] ?? current.origin;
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
            const from = canvas.positions[edge.from];
            const to = canvas.positions[edge.to];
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
            const at = canvas.positions[node.id];
            if (!at) return null;
            const info = kinds[node.kind];
            const error = errors[node.id];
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
          error={errors[editingNode.id]}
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

/** A node's settings, in a sheet over the canvas. */
function NodePanel({
  canvas,
  node,
  apps,
  error,
  onChange,
  onRenamed,
  onRemoved,
  onClose,
}: {
  canvas: Canvas;
  node: FlowNode;
  apps: FlowApp[];
  error: string | undefined;
  onChange: (next: Canvas, touched?: string) => void;
  onRenamed: (id: string) => void;
  onRemoved: () => void;
  onClose: (focus?: string) => void;
}) {
  const [name, setName] = useState(node.id);
  const [linkTo, setLinkTo] = useState<string>();
  const [linkError, setLinkError] = useState<string>();
  const problem = idProblem(canvas.spec, node.id, name);
  const update = (next: FlowNode) => onChange(replaceNode(canvas, next), node.id);
  const readable = [...ancestors(canvas.spec, node.id)];
  const next = successors(canvas.spec, node.id);
  const candidates = canvas.spec.nodes.filter(
    (item) => item.id !== node.id && !next.includes(item.id) && !isTriggerKind(item.kind),
  );

  const rename = () => {
    if (problem || name === node.id) return;
    onChange(renameNode(canvas, node.id, name), node.id);
    onRenamed(name);
  };

  return (
    <Dialog
      open
      onOpenChange={() => onClose(node.id)}
      title={kinds[node.kind].label}
      description={isTriggerKind(node.kind) ? "El disparador inicia cada ejecución." : undefined}
      className="flow-sheet"
      footer={
        <>
          {isTriggerKind(node.kind) ? null : (
            <Button
              variant="destructive"
              onClick={() => {
                const parent = canvas.spec.edges.find((edge) => edge.to === node.id)?.from;
                onChange(removeNode(canvas, node.id));
                onRemoved();
                onClose(parent);
              }}
            >
              Eliminar paso
            </Button>
          )}
          <Button onClick={() => onClose(node.id)}>Listo</Button>
        </>
      }
    >
      <div className="flow-form">
        {error ? <Alert tone="destructive">{error}</Alert> : null}
        <Field label="Nombre del paso" hint="Otros pasos lo usan para leer su salida." error={problem}>
          <Input
            value={name}
            onChange={(event) => setName(event.target.value)}
            onBlur={rename}
            onKeyDown={(event) => {
              if (event.key === "Enter") rename();
            }}
          />
        </Field>
        <NodeFields node={node} apps={apps} canvas={canvas} readable={readable} onChange={update} />
        <fieldset className="flow-group">
          <legend className="ag-label">Pasos siguientes</legend>
          {next.length ? (
            <ul className="flow-links">
              {next.map((target) => (
                <li key={target}>
                  <span>
                    <Icon name="arrow-down" size={14} /> {target}
                  </span>
                  <Button variant="ghost" size="sm" onClick={() => onChange(disconnect(canvas, node.id, target))}>
                    Quitar
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="ag-hint">Ningún paso sigue a este.</p>
          )}
          {candidates.length ? (
            <div className="flow-inline">
              <Select
                aria-label="Paso que sigue"
                placeholder="Elige un paso…"
                value={linkTo}
                options={candidates.map((item) => ({
                  value: item.id,
                  label: `${item.id} · ${kinds[item.kind].label}`,
                }))}
                onValueChange={(value) => {
                  setLinkTo(value);
                  setLinkError(undefined);
                }}
              />
              <Button
                variant="outline"
                disabled={!linkTo}
                onClick={() => {
                  if (!linkTo) return;
                  const joined = connect(canvas, node.id, linkTo);
                  if (typeof joined === "string") setLinkError(joined);
                  else {
                    onChange(joined);
                    setLinkTo(undefined);
                  }
                }}
              >
                Conectar
              </Button>
            </div>
          ) : null}
          {linkError ? (
            <p className="ag-error" role="alert">
              <Icon name="circle-alert" size={14} />
              {linkError}
            </p>
          ) : null}
        </fieldset>
      </div>
    </Dialog>
  );
}

function NodeFields({
  node,
  apps,
  canvas,
  readable,
  onChange,
}: {
  node: FlowNode;
  apps: FlowApp[];
  canvas: Canvas;
  readable: string[];
  onChange: (node: FlowNode) => void;
}) {
  const triggerSelect = (
    <Field label="Tipo de disparador">
      <Select
        value={node.kind}
        options={triggerKinds.map((kind) => ({ value: kind, label: kinds[kind].label }))}
        onValueChange={(kind) => {
          const swapped = setTrigger(canvas, kind as (typeof triggerKinds)[number]).spec.nodes.find(
            (item) => item.id === node.id,
          );
          if (swapped) onChange(swapped);
        }}
      />
    </Field>
  );
  switch (node.kind) {
    case "trigger.manual":
      return (
        <>
          {triggerSelect}
          <p className="ag-hint">Ejecutas el flujo con el botón Ejecutar.</p>
        </>
      );
    case "trigger.schedule":
      return (
        <>
          {triggerSelect}
          <Field label="Horario (cron)" hint="Cinco campos en UTC: minuto, hora, día, mes y día de la semana.">
            <Input
              value={node.cron}
              className="flow-mono"
              spellCheck={false}
              autoComplete="off"
              translate="no"
              onChange={(event) => onChange({ ...node, cron: event.target.value })}
            />
          </Field>
        </>
      );
    case "trigger.change": {
      const { watch } = node;
      const list = (value: string) =>
        value
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean);
      return (
        <>
          {triggerSelect}
          <Field label="Qué cambio lo inicia">
            <Select
              value={watch.kind}
              options={[
                { value: "kv", label: "Claves de un recurso kv" },
                { value: "sqlite", label: "Tablas de una app" },
              ]}
              onValueChange={(kind) =>
                onChange({
                  ...node,
                  watch:
                    kind === "kv"
                      ? { kind: "kv", resourceId: "", keys: ["items"] }
                      : { kind: "sqlite", appId: apps[0]?.id ?? "", tables: ["items"] },
                })
              }
            />
          </Field>
          {watch.kind === "kv" ? (
            <>
              <Field label="Id del recurso kv">
                <Input
                  value={watch.resourceId}
                  className="flow-mono"
                  spellCheck={false}
                  autoComplete="off"
                  translate="no"
                  onChange={(event) =>
                    onChange({ ...node, watch: { ...watch, resourceId: event.target.value.trim() } })
                  }
                />
              </Field>
              <Field label="Claves" hint="Separadas por comas.">
                <Input
                  defaultValue={watch.keys.join(", ")}
                  onChange={(event) => onChange({ ...node, watch: { ...watch, keys: list(event.target.value) } })}
                />
              </Field>
            </>
          ) : (
            <>
              <AppPicker
                apps={apps}
                value={watch.appId}
                onChange={(appId) => onChange({ ...node, watch: { ...watch, appId } })}
              />
              <Field label="Tablas" hint="Separadas por comas.">
                <Input
                  defaultValue={watch.tables.join(", ")}
                  onChange={(event) => onChange({ ...node, watch: { ...watch, tables: list(event.target.value) } })}
                />
              </Field>
            </>
          )}
        </>
      );
    }
    case "app.invoke":
      return <InvokeFields node={node} apps={apps} readable={readable} onChange={onChange} />;
    case "branch":
      return <BranchFields node={node} canvas={canvas} readable={readable} onChange={onChange} />;
    case "delay":
      return <DelayField node={node} onChange={onChange} />;
    case "approval":
      return (
        <p className="ag-hint">
          El flujo se detiene aquí hasta que apruebes o rechaces el paso en Ejecuciones. Si lo rechazas, la ejecución
          falla.
        </p>
      );
  }
}

function DelayField({
  node,
  onChange,
}: {
  node: Extract<FlowNode, { kind: "delay" }>;
  onChange: (node: FlowNode) => void;
}) {
  const [text, setText] = useState(String(node.minutes));
  const minutes = Number(text);
  const invalid = !Number.isInteger(minutes) || minutes < MIN_DELAY || minutes > MAX_DELAY;
  return (
    <Field
      label="Minutos de espera"
      hint="De 1 minuto a 30 días (43 200 minutos)."
      error={invalid ? "Escribe un número entero de 1 a 43 200." : undefined}
    >
      <Input
        type="number"
        inputMode="numeric"
        min={MIN_DELAY}
        max={MAX_DELAY}
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          const value = Number(event.target.value);
          if (event.target.value.trim() && Number.isFinite(value)) onChange({ ...node, minutes: value });
        }}
      />
    </Field>
  );
}

function AppPicker({ apps, value, onChange }: { apps: FlowApp[]; value: string; onChange: (appId: string) => void }) {
  if (!apps.length) {
    return (
      <Field label="Id de la app" hint="Este workspace no tiene apps que puedas elegir de una lista.">
        <Input
          value={value}
          className="flow-mono"
          spellCheck={false}
          autoComplete="off"
          translate="no"
          onChange={(event) => onChange(event.target.value.trim())}
        />
      </Field>
    );
  }
  return (
    <Field label="App">
      <Select
        value={value || undefined}
        placeholder="Elige una app…"
        options={apps.map((app) => ({ value: app.id, label: app.name }))}
        onValueChange={onChange}
      />
    </Field>
  );
}

function InvokeFields({
  node,
  apps,
  readable,
  onChange,
}: {
  node: Extract<FlowNode, { kind: "app.invoke" }>;
  apps: FlowApp[];
  readable: string[];
  onChange: (node: FlowNode) => void;
}) {
  const methods = apps.find((app) => app.id === node.appId)?.methods;
  const known = methods?.find((method) => method.name === node.method);
  const [typing, setTyping] = useState(Boolean(node.method) && !known);
  const params = known?.params ?? [];
  const setArgument = (index: number, value: FlowArgument) =>
    onChange({ ...node, arguments: node.arguments.map((item, at) => (at === index ? value : item)) });

  return (
    <>
      <AppPicker apps={apps} value={node.appId} onChange={(appId) => onChange({ ...node, appId })} />
      {methods && !typing ? (
        <Field label="Método" hint="Los métodos que conoce la plantilla de esta app.">
          <Select
            value={node.method || undefined}
            placeholder="Elige un método…"
            options={[
              ...methods.map((method) => ({
                value: method.name,
                label: method.name,
                ...(method.params.length ? { description: `Recibe ${method.params.join(" y ")}` } : {}),
              })),
              { value: OTHER_METHOD, label: "Otro método…" },
            ]}
            onValueChange={(value) => {
              if (value === OTHER_METHOD) {
                setTyping(true);
                onChange({ ...node, method: "" });
              } else onChange({ ...node, method: value });
            }}
          />
        </Field>
      ) : (
        <Field
          label="Método"
          hint={methods ? "Escribe el nombre exacto del método." : "Escribe el nombre del método que la app expone."}
        >
          <Input
            value={node.method}
            className="flow-mono"
            spellCheck={false}
            autoComplete="off"
            translate="no"
            onChange={(event) => onChange({ ...node, method: event.target.value.trim() })}
          />
        </Field>
      )}
      {methods && typing ? (
        <Button variant="link" size="sm" onClick={() => setTyping(false)}>
          Elegir de la lista
        </Button>
      ) : null}
      <fieldset className="flow-group">
        <legend className="ag-label">Argumentos</legend>
        {node.arguments.length === 0 ? <p className="ag-hint">Este paso no envía argumentos.</p> : null}
        {node.arguments.map((item, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: arguments are positional, so the position is the identity.
          <div className="flow-argument" key={`${node.id}-${index}`}>
            <div className="flow-argument-head">
              <span className="flow-argument-name">
                {params[index] ? `${index + 1}. ${params[index]}` : `${index + 1}.`}
              </span>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => onChange({ ...node, arguments: node.arguments.filter((_, at) => at !== index) })}
              >
                Quitar
              </Button>
            </div>
            <ArgumentEditor value={item} readable={readable} onChange={(value) => setArgument(index, value)} />
          </div>
        ))}
        <Button
          variant="outline"
          size="sm"
          icon="plus"
          onClick={() => onChange({ ...node, arguments: [...node.arguments, { constant: "" }] })}
        >
          Añadir argumento
        </Button>
      </fieldset>
    </>
  );
}

const sourceOptions = (readable: string[]) => [
  { value: "\u0000input", label: "Entrada del flujo" },
  ...readable.map((id) => ({ value: id, label: `Salida de ${id}` })),
];

function ReferenceEditor({
  value,
  readable,
  onChange,
}: {
  value: FlowReference;
  readable: string[];
  onChange: (value: FlowReference) => void;
}) {
  return (
    <>
      <Field label="De dónde lee">
        <Select
          value={value.source === "input" ? "\u0000input" : value.node}
          options={sourceOptions(readable)}
          onValueChange={(source) =>
            onChange(
              source === "\u0000input"
                ? { source: "input", pointer: value.pointer }
                : { source: "node", node: source, pointer: value.pointer },
            )
          }
        />
      </Field>
      <Field label="Puntero JSON" hint="Vacío para todo el valor; /items/2 para el tercer elemento.">
        <Input
          value={value.pointer}
          className="flow-mono"
          spellCheck={false}
          autoComplete="off"
          translate="no"
          placeholder="/items/0"
          onChange={(event) => onChange({ ...value, pointer: event.target.value })}
        />
      </Field>
    </>
  );
}

function ConstantEditor({ value, onChange }: { value: unknown; onChange: (value: Json) => void }) {
  const [draft, setDraft] = useState(() => constantDraft(value));
  const parsed = constantValue(draft.type, draft.text);
  // The list above can shift, as when an earlier argument is removed. A valid draft that no longer matches its value
  // takes the value's form again; an invalid draft is still being typed and stays.
  if (parsed !== undefined && JSON.stringify(parsed) !== JSON.stringify(value)) setDraft(constantDraft(value));
  const set = (next: typeof draft) => {
    setDraft(next);
    const result = constantValue(next.type, next.text);
    if (result !== undefined) onChange(result);
  };
  return (
    <div className="flow-constant">
      <Field label="Tipo">
        <Select
          value={draft.type}
          options={constantTypes}
          onValueChange={(type) =>
            set({ type: type as typeof draft.type, text: type === "boolean" ? "true" : type === "number" ? "0" : "" })
          }
        />
      </Field>
      {draft.type === "boolean" ? (
        <Field label="Valor">
          <Select
            value={draft.text}
            options={[
              { value: "true", label: "Sí" },
              { value: "false", label: "No" },
            ]}
            onValueChange={(text) => set({ ...draft, text })}
          />
        </Field>
      ) : (
        <Field
          label="Valor"
          error={
            parsed === undefined ? (draft.type === "number" ? "Escribe un número." : "Escribe JSON válido.") : undefined
          }
        >
          <Input
            value={draft.text}
            className={draft.type === "json" ? "flow-mono" : undefined}
            inputMode={draft.type === "number" ? "decimal" : undefined}
            onChange={(event) => set({ ...draft, text: event.target.value })}
          />
        </Field>
      )}
    </div>
  );
}

function ArgumentEditor({
  value,
  readable,
  onChange,
}: {
  value: FlowArgument;
  readable: string[];
  onChange: (value: FlowArgument) => void;
}) {
  const constant = "constant" in value;
  return (
    <>
      <Field label="Origen">
        <Select
          value={constant ? "constant" : "reference"}
          options={[
            { value: "constant", label: "Un valor fijo" },
            { value: "reference", label: "Un valor leído" },
          ]}
          onValueChange={(kind) => onChange(kind === "constant" ? { constant: "" } : { source: "input", pointer: "" })}
        />
      </Field>
      {constant ? (
        <ConstantEditor value={value.constant} onChange={(next) => onChange({ constant: next })} />
      ) : (
        <ReferenceEditor value={value} readable={readable} onChange={onChange} />
      )}
    </>
  );
}

function BranchFields({
  node,
  canvas,
  readable,
  onChange,
}: {
  node: Extract<FlowNode, { kind: "branch" }>;
  canvas: Canvas;
  readable: string[];
  onChange: (node: FlowNode) => void;
}) {
  const targets = successors(canvas.spec, node.id);
  const targetOptions = targets.map((id) => ({ value: id, label: id }));
  const setCase = (index: number, item: (typeof node.cases)[number]) =>
    onChange({ ...node, cases: node.cases.map((current, at) => (at === index ? item : current)) });
  const { default: fallback, ...rest } = node;
  return (
    <>
      <p className="ag-hint">
        La bifurcación sigue el primer caso que se cumple. Los pasos de los otros caminos quedan omitidos.
      </p>
      {node.cases.map((item, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the kernel takes the first case that holds, so order is identity.
        <fieldset className="flow-group" key={`${node.id}-case-${index}`}>
          <legend className="ag-label">Caso {index + 1}</legend>
          <ReferenceEditor
            value={item.read}
            readable={readable}
            onChange={(read) => setCase(index, { ...item, read })}
          />
          <Field label="Comparación">
            <Select
              value={item.compare}
              options={comparisons}
              onValueChange={(compare) => {
                const { value: _, ...base } = item;
                const typed = compare as (typeof comparisons)[number]["value"];
                setCase(
                  index,
                  typed === "exists"
                    ? { ...base, compare: typed }
                    : {
                        ...base,
                        compare: typed,
                        value:
                          typed === "less_than" || typed === "greater_than"
                            ? typeof item.value === "number"
                              ? item.value
                              : 0
                            : (item.value ?? ""),
                      },
                );
              }}
            />
          </Field>
          {item.compare === "exists" ? null : (
            <ConstantEditor
              key={item.compare}
              value={item.value}
              onChange={(value) => setCase(index, { ...item, value })}
            />
          )}
          <Field label="Ir a">
            <Select
              value={item.to || undefined}
              placeholder="Elige un paso siguiente…"
              options={targetOptions}
              onValueChange={(to) => setCase(index, { ...item, to })}
            />
          </Field>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onChange({ ...node, cases: node.cases.filter((_, at) => at !== index) })}
          >
            Quitar el caso {index + 1}
          </Button>
        </fieldset>
      ))}
      {targets.length ? (
        <Button
          variant="outline"
          size="sm"
          icon="plus"
          onClick={() =>
            onChange({
              ...node,
              cases: [
                ...node.cases,
                { read: { source: "input", pointer: "" }, compare: "exists", to: targets[0] as string },
              ],
            })
          }
        >
          Añadir caso
        </Button>
      ) : (
        <p className="ag-hint">Conecta primero los pasos que siguen a la bifurcación.</p>
      )}
      <Field label="Si ningún caso se cumple">
        <Select
          value={fallback ?? "\u0000none"}
          options={[{ value: "\u0000none", label: "No seguir" }, ...targetOptions]}
          onValueChange={(value) => onChange(value === "\u0000none" ? rest : { ...rest, default: value })}
        />
      </Field>
    </>
  );
}

/** The run history of one flow, and the run the owner opened. */
function FlowRuns({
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
  const state = detail && detail !== "failed" ? detail.run.state : undefined;

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      const result = await request<RunDetail>(`/shell/api/flow-runs/${runId}`);
      if (cancelled) return;
      setDetail((current) => (result.ok ? result.data : (current ?? "failed")));
      if (result.ok && runIsOpen(result.data.run.state)) timer = setTimeout(load, POLL_MS);
    };
    if (state === undefined || runIsOpen(state)) void load();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [runId, state]);

  if (detail === "failed") return <Alert tone="destructive">No se pudo cargar la ejecución.</Alert>;
  if (!detail) {
    return (
      <p role="status" className="ag-hint">
        Cargando la ejecución…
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
