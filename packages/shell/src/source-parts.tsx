import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { AppDraft } from "./apps";
import { Alert, Button, Checkbox, Dialog, Skeleton, Sources } from "./ui";
import "./sources.css";

export type SourceLabel = { id: string; label: string };
export type SourceParts = { references: SourceLabel[]; failures: string[] };
type SourceRow = { id: number; text: string };

export function SourcePicker({
  chatId,
  workspaceId,
  selected,
  unavailable,
  onSelect,
  disabled,
}: {
  chatId: string | null;
  workspaceId: string | null;
  selected: string[];
  unavailable: number;
  onSelect: (ids: string[]) => void;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [sources, setSources] = useState<SourceLabel[]>();
  const [failed, setFailed] = useState(false);

  async function load() {
    setSources(undefined);
    setFailed(false);
    const query = new URLSearchParams();
    if (chatId) query.set("chatId", chatId);
    else if (workspaceId) query.set("workspaceId", workspaceId);
    try {
      const response = await fetch(`/shell/api/sources?${query}`);
      if (!response.ok) throw new Error();
      setSources(((await response.json()) as { sources: SourceLabel[] }).sources);
    } catch {
      setFailed(true);
    }
  }

  return (
    <>
      <Button
        variant="outline"
        size="sm"
        aria-haspopup="dialog"
        disabled={disabled}
        onClick={() => {
          setOpen(true);
          void load();
        }}
      >
        Fuentes{selected.length ? ` (${selected.length})` : ""}
      </Button>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        size="md"
        title="Fuentes"
        description="Elige hasta dos fuentes para el próximo mensaje."
        footer={
          <>
            {selected.length > 0 && (
              <Button variant="outline" onClick={() => onSelect([])}>
                Quitar selección
              </Button>
            )}
            <Button onClick={() => setOpen(false)}>Listo</Button>
          </>
        }
      >
        {failed ? (
          <Alert
            tone="destructive"
            title="No se pudieron cargar las fuentes."
            action={
              <Button variant="outline" size="sm" onClick={() => void load()}>
                Reintentar
              </Button>
            }
          />
        ) : !sources ? (
          <>
            <p className="ag-hint" role="status">
              Cargando fuentes…
            </p>
            <Skeleton height="1.25rem" />
            <Skeleton height="1.25rem" />
          </>
        ) : sources.length === 0 ? (
          <p className="ag-hint" role="status">
            No hay fuentes aprobadas disponibles.
          </p>
        ) : null}
        {sources && (sources.length > 0 || unavailable > 0) && (
          <fieldset className="ag-fieldset source-options">
            {sources.map(({ id, label }) => (
              <Checkbox
                key={id}
                label={label}
                checked={selected.includes(id)}
                disabled={selected.length === 2 && !selected.includes(id)}
                onChange={(event) =>
                  onSelect(event.target.checked ? [...selected, id] : selected.filter((item) => item !== id))
                }
              />
            ))}
            {Array.from({ length: unavailable }, (_, index) => `hidden-${index}`).map((key) => (
              <Checkbox key={key} label="No disponible para ti" disabled />
            ))}
          </fieldset>
        )}
      </Dialog>
    </>
  );
}

export function SourceCitations({
  references,
  failures,
  chatId,
  onDraft,
}: SourceParts & { chatId: string | null; onDraft: (draft: AppDraft) => void }) {
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState({ label: "", text: "" });
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<{ id: string; rows: SourceRow[] }>();
  const [selected, setSelected] = useState<number[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  /** Why the excerpt did not load: the kernel no longer offers it, or the request failed and can be sent again. */
  const [failure, setFailure] = useState<"missing" | "transient">();
  const request = useRef<AbortController | undefined>(undefined);
  const shown = useRef<SourceLabel>(undefined);
  const excerpt = useRef<HTMLParagraphElement>(null);
  const retryButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);

  /** A failed load replaces the excerpt with an Alert; focus waiting on the excerpt moves to what the Alert leaves. */
  function fail(why: "missing" | "transient") {
    const waiting = document.activeElement === excerpt.current;
    flushSync(() => setFailure(why));
    if (waiting) (retryButton.current ?? closeButton.current)?.focus();
  }

  function close() {
    request.current?.abort();
    setOpen(false);
  }

  async function show(reference: SourceLabel) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    shown.current = reference;
    setFailure(undefined);
    setResult(undefined);
    setSelected([]);
    setError("");
    setDetail({ label: reference.label, text: "Cargando extracto…" });
    setLoading(true);
    setOpen(true);
    try {
      const response = await fetch(`/shell/api/source-results/${encodeURIComponent(reference.id)}`, {
        signal: controller.signal,
      });
      if (response.status === 404) return fail("missing");
      if (!response.ok) throw new Error();
      const data = (await response.json()) as { label: string; excerpt: string; rows?: SourceRow[] };
      if (controller.signal.aborted) return;
      setDetail({ label: data.label, text: data.excerpt });
      if (data.rows?.length) setResult({ id: reference.id, rows: data.rows });
    } catch {
      if (!controller.signal.aborted) fail("transient");
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  function retry() {
    if (!shown.current) return;
    // Reintentar goes away while the excerpt loads; focus waits on the excerpt, which then reads it out.
    flushSync(() => setFailure(undefined));
    excerpt.current?.focus();
    void show(shown.current);
  }

  async function preview() {
    if (!chatId || !result || !selected.length) return;
    setPending(true);
    setError("");
    try {
      const response = await fetch(`/shell/api/chats/${chatId}/source-drafts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ resultId: result.id, rowIds: selected }),
      });
      if (response.status === 404) {
        setResult(undefined);
        setDetail((current) => ({ ...current, text: "" }));
        setError("La selección de la fuente ya no está disponible.");
        return;
      }
      if (!response.ok) throw new Error();
      const { draft } = (await response.json()) as { draft: AppDraft };
      close();
      onDraft(draft);
    } catch {
      setError("No se pudo abrir la vista previa.");
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <Sources
        sources={references}
        failures={failures}
        onOpen={(reference) => void show(reference)}
        disabled={pending}
      />
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next) close();
        }}
        dismissible={!pending}
        size="md"
        title={detail.label}
        footer={
          <>
            <Button ref={closeButton} variant="outline" aria-disabled={pending || undefined} onClick={close}>
              Cerrar fuente
            </Button>
            {result && chatId && (
              <Button aria-disabled={pending || !selected.length || undefined} onClick={() => void preview()}>
                Vista previa ({selected.length})
              </Button>
            )}
          </>
        }
      >
        {failure ? (
          <Alert
            tone="destructive"
            title={failure === "missing" ? "Fuente no disponible." : "No se pudo cargar el extracto."}
            action={
              failure === "transient" && (
                <Button ref={retryButton} variant="outline" size="sm" onClick={retry}>
                  Reintentar
                </Button>
              )
            }
          />
        ) : (
          <p ref={excerpt} tabIndex={-1} className={loading ? "ag-hint source-text" : "source-text"} aria-live="polite">
            {detail.text}
          </p>
        )}
        {result && chatId && (
          <fieldset className="ag-fieldset source-options">
            <legend className="ag-field-label">Elige las filas para tu app privada</legend>
            {result.rows.map(({ id, text }) => (
              <Checkbox
                key={id}
                className="source-row"
                label={text}
                checked={selected.includes(id)}
                disabled={pending}
                onChange={(event) =>
                  setSelected((ids) => (event.target.checked ? [...ids, id] : ids.filter((value) => value !== id)))
                }
              />
            ))}
          </fieldset>
        )}
        {error && <Alert tone="destructive" title={error} />}
      </Dialog>
    </>
  );
}
