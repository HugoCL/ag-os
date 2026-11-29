import { useId, useRef, useState } from "react";

export type SourceLabel = { id: string; label: string };
export type SourceParts = { references: SourceLabel[]; failures: string[] };

export function SourcePicker({
  chatId,
  workspaceId,
  selected,
  onSelect,
  disabled,
}: {
  chatId: string | null;
  workspaceId: string | null;
  selected: string[];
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
      <button type="button" aria-haspopup="dialog" disabled={disabled} onClick={() => void open()}>
        Fuentes{selected.length ? ` (${selected.length})` : ""}
      </button>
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

export function SourceCitations({ references, failures }: SourceParts) {
  const title = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const [detail, setDetail] = useState({ label: "", text: "" });
  const request = useRef<AbortController | undefined>(undefined);

  async function open(reference: SourceLabel) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setDetail({ label: reference.label, text: "Cargando extracto…" });
    dialog.current?.showModal();
    try {
      const response = await fetch(`/shell/api/source-results/${encodeURIComponent(reference.id)}`, {
        signal: controller.signal,
      });
      if (!response.ok) throw new Error();
      const data = (await response.json()) as { label: string; excerpt: string };
      setDetail({ label: data.label, text: data.excerpt });
    } catch {
      if (!controller.signal.aborted) setDetail({ label: reference.label, text: "Fuente no disponible." });
    }
  }

  return (
    <>
      {references.length > 0 && (
        <ul className="source-citations" aria-label="Fuentes citadas">
          {references.map((reference) => (
            <li key={reference.id}>
              <button type="button" aria-haspopup="dialog" onClick={() => void open(reference)}>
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
      <dialog className="source-dialog" ref={dialog} aria-labelledby={title} onClose={() => request.current?.abort()}>
        <h2 id={title}>{detail.label}</h2>
        <p className="source-excerpt" aria-live="polite">
          {detail.text}
        </p>
        <button type="button" onClick={() => dialog.current?.close()}>
          Cerrar fuente
        </button>
      </dialog>
    </>
  );
}
