import { type KeyboardEvent, type PointerEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { FlowInfo } from "../../protocol/src/store-api.ts";
import { type Detail, type RunDetail, request } from "./flow-api.ts";
import {
  afterRun,
  afterSave,
  exclusive,
  leaveDone,
  PROPOSED_NAME,
  parseRunInput,
  proposalEdited,
  proposalToConfirm,
  runTarget,
  unsaved,
  versionLines,
} from "./flow-editing.ts";
import {
  addNode,
  blame,
  type Canvas,
  discardDrafts,
  edgeLabel,
  emptySpec,
  type FlowApp,
  type FlowNode,
  type FlowSpec,
  invalidDrafts,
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
import { Alert, Badge, Button, Dialog, Field, Icon, Input, Tabs } from "./ui";
import "./flows.css";

type Proposal = {
  id: string;
  chatId: string;
  workspaceId: string;
  state: "proposed" | "cancelled" | "confirmed";
  flowId: string | null;
  spec: FlowSpec;
  sourced: boolean;
};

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

/**
 * The flows of one workspace and the way to start a new one. With no workspace yet, a new flow provisions the
 * personal one, as a first chat does, and `onOpen` names it so the Shell selects it.
 */
export function FlowList({
  workspaceId,
  onOpen,
}: {
  workspaceId: string | null;
  onOpen: (flowId: string, workspaceId: string) => void;
}) {
  const [flows, setFlows] = useState<FlowInfo[] | "failed">();
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [nameError, setNameError] = useState<string>();
  const [pending, setPending] = useState(false);
  const creation = useRef(false);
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

  // The button and Enter in the form both create, so one guard covers both.
  const create = () =>
    exclusive(creation, async () => {
      if (!name.trim()) {
        setNameError("Escribe un nombre para el flujo.");
        return;
      }
      setPending(true);
      const result = await request<Detail>("/shell/api/flows", "POST", {
        ...(workspaceId ? { workspaceId } : {}),
        name: name.trim(),
        spec: emptySpec(),
      });
      setPending(false);
      if (result.ok) onOpen(result.data.flow.id, result.data.flow.workspaceId);
      else setNameError(result.error ?? "No se pudo crear el flujo.");
    });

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
        <Button icon="plus" onClick={() => setCreating(true)}>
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
                  onOpen(flow.id, flow.workspaceId);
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
            <Button loading={pending} disabled={pending} onClick={() => void create()}>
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

/** One flow: its canvas and its runs. `onUnsavedChange` lets the Shell ask before it navigates away or reloads. */
export function FlowEditor({
  flowId,
  onBack,
  onUnsavedChange,
}: {
  flowId: string;
  onBack: () => void;
  onUnsavedChange?: (unsaved: boolean) => void;
}) {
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
  // The spec of the enabled version when it is older than the latest saved one, or its failed load.
  const [enabledSpec, setEnabledSpec] = useState<{ version: number; spec: FlowSpec | "failed" }>();
  const [enabledLoad, setEnabledLoad] = useState(0);
  const [asking, setAsking] = useState(false);
  const [input, setInput] = useState("");
  const [inputError, setInputError] = useState<string>();
  const [runError, setRunError] = useState<string>();
  const running = useRef(false);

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

  const older =
    detail && typeof detail === "object" && detail.flow.enabled && detail.flow.version !== detail.latest
      ? detail.flow.version
      : undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `enabledLoad` asks again after a failed load.
  useEffect(() => {
    if (older === undefined) return;
    let cancelled = false;
    void request<Detail>(`/shell/api/flows/${flowId}?version=${older}`).then((result) => {
      if (!cancelled) setEnabledSpec({ version: older, spec: result.ok ? result.data.spec : "failed" });
    });
    return () => {
      cancelled = true;
    };
  }, [flowId, older, enabledLoad]);

  useEffect(() => {
    if (canvas) saveLayout(flowId, canvas.positions);
  }, [flowId, canvas]);

  const dirty = canvas !== undefined && unsaved(canvas, saved);
  useEffect(() => {
    onUnsavedChange?.(dirty);
  }, [dirty, onUnsavedChange]);
  useEffect(() => () => onUnsavedChange?.(false), [onUnsavedChange]);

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
  const invalid = invalidDrafts(canvas);
  const target = runTarget(detail, enabledSpec?.version === flow.version ? enabledSpec.spec : undefined);
  const lines = versionLines(detail, dirty, target);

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
    if (!canvas || invalidDrafts(canvas).size) return;
    const sent = canvas.spec;
    const sentText = JSON.stringify(sent);
    setBusy("save");
    setFlowError(undefined);
    const result = await request<Detail>(`/shell/api/flows/${flowId}`, "PATCH", { spec: sent });
    setBusy(undefined);
    if (result.ok) {
      const next = result.data;
      setDetail(next);
      setSaved(JSON.stringify(next.spec));
      // Edits made while the save was pending stay, and keep the flow unsaved.
      setCanvas((current) => current && afterSave(sentText, current, next.spec));
      setErrors(new Map());
      setNotice(`Guardado como versión ${next.latest}.`);
      return;
    }
    const message = result.error ?? "No se pudo guardar el flujo.";
    const nodes = blame(sent, message, new Set(apps.map(({ id }) => id)));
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
      setNotice(action === "enable" ? "Flujo activado." : "Flujo desactivado.");
    } else setFlowError(result.error ?? "No se pudo cambiar el flujo.");
  }

  const run = () =>
    exclusive(running, async () => {
      const parsed = parseRunInput(input);
      if (!parsed.ok) {
        setInputError(parsed.error);
        return;
      }
      setBusy("run");
      setRunError(undefined);
      const result = await request<RunDetail>(`/shell/api/flows/${flowId}/run`, "POST", { input: parsed.value });
      setBusy(undefined);
      const after = afterRun(result, input);
      setAsking(after.asking);
      setInput(after.input);
      setRunError(after.error);
      if (!result.ok) return;
      setOpenRun(result.data.run.id);
      setRunsVersion((value) => value + 1);
      setTab("runs");
    });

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
            <span className="ag-hint">{lines.status}</span>
          </p>
        </div>
        <div className="flow-actions">
          <Button
            variant={dirty ? "default" : "outline"}
            loading={busy === "save"}
            disabled={!dirty || invalid.size > 0 || busy === "save"}
            title={invalid.size ? "Corrige o descarta los valores no válidos para guardar." : undefined}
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
          {"manual" in target && target.manual ? (
            <Button
              variant="outline"
              icon="play"
              loading={busy === "run"}
              disabled={busy === "run"}
              aria-disabled={!target.enabled || undefined}
              aria-describedby={lines.run ? "flow-run-version" : undefined}
              title={target.enabled ? undefined : "Activa el flujo para ejecutarlo."}
              onClick={() => {
                if (!target.enabled) {
                  setFlowError("Activa el flujo para ejecutarlo.");
                  return;
                }
                setInputError(undefined);
                setRunError(undefined);
                setAsking(true);
              }}
            >
              Ejecutar
            </Button>
          ) : null}
        </div>
      </header>
      {lines.run ? (
        <p className="ag-hint flow-run-version" id="flow-run-version">
          {lines.run}
        </p>
      ) : null}
      {"pending" in target && target.pending === "failed" ? (
        <Alert
          tone="destructive"
          action={
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setEnabledSpec(undefined);
                setEnabledLoad((value) => value + 1);
              }}
            >
              Reintentar
            </Button>
          }
        >
          No se pudo cargar la versión activa, así que Ejecutar no está disponible.
        </Alert>
      ) : null}
      {flowError ? <Alert tone="destructive">{flowError}</Alert> : null}
      {invalid.size ? (
        <Alert
          tone="warning"
          action={
            <Button size="sm" variant="outline" onClick={() => change(discardDrafts(canvas))}>
              Descartar
            </Button>
          }
        >
          {invalid.size === 1
            ? "Un paso tiene un valor no válido. Corrígelo o descártalo para guardar."
            : `${invalid.size} pasos tienen valores no válidos. Corrígelos o descártalos para guardar.`}
        </Alert>
      ) : null}
      {notice ? (
        <p className="ag-hint flow-notice" role="status">
          {notice}
        </p>
      ) : null}
      {lines.stale ? (
        <Alert
          tone="warning"
          action={
            <Button size="sm" variant="outline" onClick={() => void toggle("enable")}>
              Activar la versión {detail.latest}
            </Button>
          }
        >
          {lines.stale}
        </Alert>
      ) : null}
      {detail.sourced && (!flow.enabled || staleVersion) ? (
        <Alert tone="warning">
          Este flujo viene de un chat que leyó fuentes externas. Al activarlo, las apps que llama heredan esas fuentes
          para siempre.
        </Alert>
      ) : null}
      <Dialog
        open={asking}
        onOpenChange={(open) => {
          if (!open && busy !== "run") setAsking(false);
        }}
        title={`Ejecutar la versión ${target.version}`}
        description="Los pasos pueden leer esta entrada con «Entrada del flujo». Déjala vacía para no enviar nada."
        size="sm"
        footer={
          <>
            <Button variant="ghost" disabled={busy === "run"} onClick={() => setAsking(false)}>
              Cancelar
            </Button>
            <Button icon="play" loading={busy === "run"} disabled={busy === "run"} onClick={() => void run()}>
              Ejecutar
            </Button>
          </>
        }
      >
        {runError ? <Alert tone="destructive">{runError}</Alert> : null}
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void run();
          }}
        >
          <Field label="Entrada (JSON, opcional)" error={inputError}>
            <Input
              value={input}
              className="flow-mono"
              spellCheck={false}
              autoComplete="off"
              translate="no"
              placeholder='{"nombre": "Mudanza"}'
              onChange={(event) => {
                setInput(event.target.value);
                setInputError(undefined);
                setRunError(undefined);
              }}
            />
          </Field>
        </form>
      </Dialog>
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
 * disabled, or discards it. Nothing here saves a version or runs anything before the confirm. `onUnsavedChange` lets
 * the Shell ask before it navigates away from edits; Confirmar and Descartar leave without asking.
 */
export function FlowProposalEditor({
  proposalId,
  onConfirmed,
  onBack,
  onUnsavedChange,
}: {
  proposalId: string;
  onConfirmed: (flowId: string, replace?: boolean) => void;
  onBack: (chatId: string | undefined) => void;
  onUnsavedChange?: (unsaved: boolean) => void;
}) {
  const [proposal, setProposal] = useState<Proposal | "failed" | "missing">();
  const [apps, setApps] = useState<FlowApp[]>([]);
  const [canvas, setCanvas] = useState<Canvas>();
  const [name, setName] = useState(PROPOSED_NAME);
  const [nameError, setNameError] = useState<string>();
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(new Map());
  const [flowError, setFlowError] = useState<string>();
  const [busy, setBusy] = useState<"confirm" | "cancel">();
  // Confirmar and Descartar share one flag, so a second click in the same frame sends nothing.
  const pending = useRef(false);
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

  const proposed = useMemo(() => (typeof proposal === "object" ? JSON.stringify(proposal.spec) : ""), [proposal]);
  const edited =
    typeof proposal === "object" &&
    proposal.state === "proposed" &&
    canvas !== undefined &&
    proposalEdited(canvas, proposed, name);
  useEffect(() => {
    onUnsavedChange?.(edited);
    if (!edited) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [edited, onUnsavedChange]);
  useEffect(() => () => onUnsavedChange?.(false), [onUnsavedChange]);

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

  const invalid = invalidDrafts(canvas);
  const mark = (unsaved: boolean) => onUnsavedChange?.(unsaved);

  function change(next: Canvas, touched?: string) {
    // The canvas is locked while Confirmar or Descartar is in flight: the request already carries the spec.
    if (pending.current) return;
    setCanvas(next);
    if (touched && errors.has(touched)) {
      const rest = new Map(errors);
      rest.delete(touched);
      setErrors(rest);
    }
  }

  const confirm = () =>
    exclusive(pending, async () => {
      if (!canvas) return;
      const sending = proposalToConfirm(name, canvas);
      if ("blocked" in sending) {
        if (sending.blocked === "name") setNameError("Escribe un nombre para el flujo.");
        return;
      }
      setBusy("confirm");
      setFlowError(undefined);
      const result = await request<Detail>(`/shell/api/flow-proposals/${proposalId}/confirm`, "POST", sending);
      setBusy(undefined);
      if (result.ok) {
        const flowId = result.data.flow.id;
        saveLayout(flowId, canvas.positions);
        leaveDone(mark, () => onConfirmed(flowId, true));
        return;
      }
      const message = result.error ?? "No se pudo confirmar el flujo.";
      if (message === "Nombre no válido.") {
        setNameError(message);
        return;
      }
      const nodes = blame(sending.spec, message, new Set(apps.map(({ id }) => id)));
      setErrors(new Map(nodes.map((id) => [id, message])));
      setFlowError(nodes.length ? "El flujo no se creó. Revisa los pasos marcados." : message);
    });

  const discard = () =>
    exclusive(pending, async () => {
      setBusy("cancel");
      setFlowError(undefined);
      const result = await request<Proposal>(`/shell/api/flow-proposals/${proposalId}/cancel`, "POST");
      setBusy(undefined);
      if (result.ok) leaveDone(mark, () => onBack(chatId));
      else setFlowError(result.error ?? "No se pudo descartar la propuesta.");
    });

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
            disabled={busy !== undefined}
            onClick={() => void discard()}
          >
            Descartar
          </Button>
          <Button
            loading={busy === "confirm"}
            disabled={busy !== undefined || invalid.size > 0}
            title={invalid.size ? "Corrige o descarta los valores no válidos para confirmar." : undefined}
            onClick={() => void confirm()}
          >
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
      {invalid.size ? (
        <Alert
          tone="warning"
          action={
            <Button
              size="sm"
              variant="outline"
              disabled={busy !== undefined}
              onClick={() => change(discardDrafts(canvas))}
            >
              Descartar valores
            </Button>
          }
        >
          {invalid.size === 1
            ? "Un paso tiene un valor no válido. Corrígelo o descártalo para confirmar."
            : `${invalid.size} pasos tienen valores no válidos. Corrígelos o descártalos para confirmar.`}
        </Alert>
      ) : null}
      <form
        className="flow-proposal-name"
        onSubmit={(event) => {
          event.preventDefault();
          void confirm();
        }}
      >
        <Field label="Nombre del flujo" error={nameError}>
          <Input
            value={name}
            name="nombre"
            maxLength={256}
            autoComplete="off"
            disabled={busy !== undefined}
            onChange={(event) => {
              setName(event.target.value);
              setNameError(undefined);
            }}
          />
        </Field>
      </form>
      <FlowCanvas canvas={canvas} apps={apps} errors={errors} onChange={change} locked={busy !== undefined} />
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

/**
 * The SVG canvas. Each node is a focusable control: arrows move it, Enter opens its settings. A `locked` canvas is
 * inert, so it takes no edits while a request that carries its spec is in flight.
 */
export function FlowCanvas({
  canvas,
  apps,
  errors,
  onChange,
  locked = false,
}: {
  canvas: Canvas;
  apps: FlowApp[];
  errors: ReadonlyMap<string, string>;
  onChange: (next: Canvas, touched?: string) => void;
  locked?: boolean;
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

  // A kernel refusal and a field that holds an invalid draft both flag the node; the refusal is the newer news.
  const flags = new Map([...invalidDrafts(canvas), ...errors]);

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
    <div className="flow-canvas-view" inert={locked || undefined} aria-busy={locked || undefined}>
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
            const error = flags.get(node.id);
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
