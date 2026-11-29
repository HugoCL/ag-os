import { useEffect, useState } from "react";
import type { AppSpec } from "../../agent/src/app-spec";
import type { UiSurfaceV1 } from "../../agent/src/ui-surface";
import { UiSurface } from "./ui-surface";

export type AppSummary = { id: string; name: string; private?: true };
export type AppDraft = {
  id: string;
  state: "previewed" | "cancelled" | "confirmed";
  spec: AppSpec;
  appId: string | null;
  sourced?: true;
};

type Checklist = { title: string; items: { text: string; done: boolean }[]; private?: true };

function checklist(title: string, items: string[]): UiSurfaceV1 {
  return { version: 1, blocks: [{ kind: "checklist", title, items }] };
}

function post(path: string, body: Record<string, unknown> = {}) {
  return fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

export function AppDraftPanel({
  draft,
  externallySourced,
  onBack,
  onCancel,
}: {
  draft: AppDraft;
  externallySourced: boolean;
  onBack: () => void;
  onCancel: () => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [confirmationRefused, setConfirmationRefused] = useState(false);
  const blocked = confirmationRefused || (draft.sourced ? draft.spec.items.length === 0 : externallySourced);

  async function decide(action: "confirm" | "cancel") {
    setPending(true);
    setError("");
    try {
      const response = await post(`/shell/api/drafts/${draft.id}/${action}`);
      if (action === "confirm" && response.status === 409) {
        const refusal = (await response.json()) as { code?: string };
        if (refusal.code === "source_restricted" || refusal.code === "source_unavailable") {
          setConfirmationRefused(true);
          return;
        }
      }
      if (!response.ok) throw new Error();
      if (action === "cancel") onCancel();
      else window.location.assign(`/shell/apps/${(await response.json()).appId}`);
    } catch {
      setError(action === "confirm" ? "No se pudo crear la app." : "No se pudo cancelar el borrador.");
    } finally {
      setPending(false);
    }
  }

  return (
    <aside className="app-draft" aria-labelledby="app-draft-heading">
      <button type="button" className="draft-back" onClick={onBack}>
        Volver al chat
      </button>
      <h2 id="app-draft-heading" tabIndex={-1}>
        App en borrador
      </h2>
      <p className="muted" role="status">
        {draft.sourced
          ? blocked
            ? "La selección de la fuente ya no está disponible."
            : "Solo estas filas se copiarán a tu app privada."
          : blocked
            ? "Este chat usó fuentes externas; no se puede crear la app."
            : "Revisa la lista antes de crear la app."}
      </p>
      {!(draft.sourced && blocked) && (
        <UiSurface
          surface={checklist(draft.spec.title, draft.spec.items)}
          checklistItem={(text) => (draft.sourced ? <span className="source-excerpt">{text}</span> : text)}
        />
      )}
      <div className="app-actions">
        {!blocked && (
          <button type="button" className="primary" disabled={pending} onClick={() => void decide("confirm")}>
            Confirmar
          </button>
        )}
        <button type="button" disabled={pending} onClick={() => void decide("cancel")}>
          Cancelar
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
    </aside>
  );
}

export function AppList({ apps, onCreate }: { apps: AppSummary[]; onCreate: (() => void) | undefined }) {
  return (
    <section className="empty" aria-labelledby="apps-heading">
      <h1 id="apps-heading">Apps</h1>
      {apps.length === 0 ? (
        <p className="muted">Aún no tienes apps.</p>
      ) : (
        <ul>
          {apps.map((app) => (
            <li key={app.id}>
              <a href={`/shell/apps/${app.id}`}>{app.name}</a>
              {app.private && <span className="muted"> · Privada</span>}
            </li>
          ))}
        </ul>
      )}
      {onCreate && (
        <button type="button" className="primary" onClick={onCreate}>
          Crear app
        </button>
      )}
    </section>
  );
}

export function RunningApp({ id }: { id: string }) {
  const [view, setView] = useState<Checklist>();
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [text, setText] = useState("");
  const path = `/shell/api/apps/${id}`;
  const limit = view?.private ? 100 : 20;

  useEffect(() => {
    const controller = new AbortController();
    void fetch(path, { signal: controller.signal })
      .then(async (response) => {
        if (response.status === 404) setError("App no disponible. No tienes permiso para verla o ya no existe.");
        else if (!response.ok) setError("No se pudo abrir la app.");
        else setView(await response.json());
      })
      .catch(() => {
        if (!controller.signal.aborted) setError("No se pudo abrir la app.");
      });
    return () => controller.abort();
  }, [path]);

  async function mutate(action: "toggle" | "add", body: Record<string, unknown>) {
    setPending(true);
    setError("");
    try {
      const response = await post(`${path}/${action}`, body);
      if (!response.ok) throw new Error();
      setView(await response.json());
      if (action === "add") setText("");
    } catch {
      setError("No se pudo actualizar la lista.");
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="app-view" aria-labelledby="app-heading">
      <a href="/shell/apps">Volver a tus apps</a>
      <h1 id="app-heading">{view?.title ?? "App"}</h1>
      {view?.private && <p className="muted">App privada</p>}
      {error && <p role="alert">{error}</p>}
      {!view && !error && <p role="status">Cargando app…</p>}
      {view && (
        <>
          <UiSurface
            surface={checklist(
              "Tareas",
              view.items.map((item) => item.text),
            )}
            checklistItem={(label, index) => (
              <label className="app-check">
                <input
                  type="checkbox"
                  checked={view.items[index]?.done ?? false}
                  disabled={pending}
                  onChange={(event) => void mutate("toggle", { index, done: event.target.checked })}
                />
                {view.private ? <span className="source-excerpt">{label}</span> : label}
              </label>
            )}
          />
          {view.items.length < limit ? (
            <form
              className="app-actions"
              onSubmit={(event) => {
                event.preventDefault();
                if (!pending && text.trim()) void mutate("add", { text });
              }}
            >
              <input
                aria-label="Nueva tarea"
                placeholder="Nueva tarea"
                maxLength={120}
                value={text}
                onChange={(event) => setText(event.target.value)}
              />
              <button type="submit" disabled={pending || !text.trim()}>
                Añadir
              </button>
            </form>
          ) : (
            <p className="muted">La lista llegó al límite de {limit} tareas.</p>
          )}
        </>
      )}
    </section>
  );
}
