import { useId, useRef, useState } from "react";
import type { AppDraft } from "./apps";
import { Button } from "./ui";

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
  const title = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const [sources, setSources] = useState<SourceLabel[]>([]);
  const [status, setStatus] = useState("");

  async function open() {
    dialog.current?.showModal();
    setSources([]);
    setStatus("Cargando fuentes…");
    const query = new URLSearchParams();
    if (chatId) query.set("chatId", chatId);
    else if (workspaceId) query.set("workspaceId", workspaceId);
    try {
      const response = await fetch(`/shell/api/sources?${query}`);
      if (!response.ok) throw new Error();
      const data = (await response.json()) as { sources: SourceLabel[] };
      setSources(data.sources);
      setStatus(data.sources.length ? "" : "No hay fuentes aprobadas disponibles.");
    } catch {
      setStatus("No se pudieron cargar las fuentes.");
    }
  }

  return (
    <>
      <Button variant="outline" size="sm" aria-haspopup="dialog" disabled={disabled} onClick={() => void open()}>
        Fuentes{selected.length ? ` (${selected.length})` : ""}
      </Button>
      <dialog className="source-dialog" ref={dialog} aria-labelledby={title}>
        <h2 id={title}>Fuentes</h2>
        <p>Elige hasta dos fuentes para el próximo mensaje.</p>
        {status && <p role="status">{status}</p>}
        <div className="source-options">
          {sources.map(({ id, label }) => (
            <label key={id}>
              <input
                type="checkbox"
                checked={selected.includes(id)}
                disabled={selected.length === 2 && !selected.includes(id)}
                onChange={(event) =>
                  onSelect(event.target.checked ? [...selected, id] : selected.filter((item) => item !== id))
                }
              />
              {label}
            </label>
          ))}
          {Array.from({ length: unavailable }, (_, index) => `hidden-${index}`).map((key) => (
            <label key={key} className="muted">
              <input type="checkbox" disabled />
              No disponible para ti
            </label>
          ))}
        </div>
        {selected.length > 0 && (
          <button type="button" onClick={() => onSelect([])}>
            Quitar selección
          </button>
        )}
        <button type="button" onClick={() => dialog.current?.close()}>
          Listo
        </button>
      </dialog>
    </>
  );
}

export function SourceCitations({
  references,
  failures,
  chatId,
  onDraft,
}: SourceParts & { chatId: string | null; onDraft: (draft: AppDraft) => void }) {
  const title = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const [detail, setDetail] = useState({ label: "", text: "" });
  const [result, setResult] = useState<{ id: string; rows: SourceRow[] }>();
  const [selected, setSelected] = useState<number[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<AbortController | undefined>(undefined);

  async function open(reference: SourceLabel) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setResult(undefined);
    setSelected([]);
    setError("");
    setDetail({ label: reference.label, text: "Cargando extracto…" });
    dialog.current?.showModal();
    try {
      const response = await fetch(`/shell/api/source-results/${encodeURIComponent(reference.id)}`, {
        signal: controller.signal,
      });
      if (!response.ok) throw new Error();
      const data = (await response.json()) as { label: string; excerpt: string; rows?: SourceRow[] };
      if (controller.signal.aborted) return;
      setDetail({ label: data.label, text: data.excerpt });
      if (data.rows?.length) setResult({ id: reference.id, rows: data.rows });
    } catch {
      if (!controller.signal.aborted) setDetail({ label: reference.label, text: "Fuente no disponible." });
    }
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
      dialog.current?.close();
      onDraft(draft);
    } catch {
      setError("No se pudo abrir la vista previa.");
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      {references.length > 0 && (
        <ul className="source-citations" aria-label="Fuentes citadas">
          {references.map((reference) => (
            <li key={reference.id}>
              <button type="button" aria-haspopup="dialog" disabled={pending} onClick={() => void open(reference)}>
                {reference.label}
              </button>
            </li>
          ))}
        </ul>
      )}
      {[...new Set(failures)].map((failure) => (
        <p key={failure} className="muted">
          {failure}
        </p>
      ))}
      <dialog
        className="source-dialog"
        ref={dialog}
        aria-labelledby={title}
        onClose={() => request.current?.abort()}
        onCancel={(event) => {
          if (pending) event.preventDefault();
        }}
      >
        <h2 id={title}>{detail.label}</h2>
        <p className="source-excerpt" aria-live="polite">
          {detail.text}
        </p>
        {result && chatId && (
          <>
            <fieldset className="source-options">
              <legend>Elige las filas para tu app privada</legend>
              {result.rows.map(({ id, text }) => (
                <label key={id}>
                  <input
                    type="checkbox"
                    checked={selected.includes(id)}
                    disabled={pending}
                    onChange={(event) =>
                      setSelected((ids) => (event.target.checked ? [...ids, id] : ids.filter((value) => value !== id)))
                    }
                  />
                  <span className="source-excerpt">{text}</span>
                </label>
              ))}
            </fieldset>
            <button
              className="primary"
              type="button"
              disabled={pending || !selected.length}
              onClick={() => void preview()}
            >
              Vista previa ({selected.length})
            </button>
          </>
        )}
        {error && <p role="alert">{error}</p>}
        <button type="button" disabled={pending} onClick={() => dialog.current?.close()}>
          Cerrar fuente
        </button>
      </dialog>
    </>
  );
}
