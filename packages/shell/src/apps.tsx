import { useCallback, useEffect, useRef, useState } from "react";
import type { AppSpec } from "../../agent/src/app-spec";
import type { UiSurfaceV1 } from "../../agent/src/ui-surface";
import { liveViews, serialLoads } from "./live.ts";
import { UiSurface } from "./ui-surface";
import "./apps.css";

export type AppSummary = { id: string; name: string; private?: true };
export type AppDraft = {
  id: string;
  state: "previewed" | "cancelled" | "confirmed";
  spec: AppSpec;
  appId: string | null;
  sourced?: true;
};

type Checklist = { title: string; items: { text: string; done: boolean }[]; private?: true };
type AppAccess = {
  origin: string;
  alternate: boolean;
  active: string | null;
  providers: { id: string; label: string; linked: boolean }[];
};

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

/** The app list. `failed` says the last load failed; a list loaded earlier stays on screen beside the error. */
export function AppList({
  apps,
  failed,
  onRetry,
  onCreate,
}: {
  apps: AppSummary[] | undefined;
  failed: boolean;
  onRetry: () => void;
  onCreate: (() => void) | undefined;
}) {
  const section = useRef<HTMLElement>(null);
  return (
    <section ref={section} className="empty app-list-view" aria-label="Apps" tabIndex={-1}>
      {failed ? (
        <>
          <p role="alert">No se pudieron cargar las apps.</p>
          <button
            type="button"
            onClick={() => {
              // Reintentar goes away while the list loads; focus waits on the list's section.
              section.current?.focus();
              onRetry();
            }}
          >
            Reintentar
          </button>
        </>
      ) : (
        !apps && <p role="status">Cargando apps…</p>
      )}
      {apps &&
        (apps.length === 0 ? (
          <p className="muted">Aún no tienes apps.</p>
        ) : (
          <ul className="app-list">
            {apps.map((app) => (
              <li key={app.id}>
                <a href={`/shell/apps/${app.id}`}>{app.name}</a>
                {app.private && <span className="muted"> · Privada</span>}
              </li>
            ))}
          </ul>
        ))}
      {apps && onCreate && (
        <button type="button" className="primary" onClick={onCreate}>
          Crear app
        </button>
      )}
    </section>
  );
}

/** The server's text for a busy App, or `fallback` for any other failure. */
async function failure(response: Response, fallback: string) {
  if (response.status !== 503) return fallback;
  const body = (await response.json().catch(() => null)) as { code?: unknown; error?: unknown } | null;
  return body?.code === "busy" && typeof body.error === "string" ? body.error : fallback;
}

/**
 * Whether a view on screen lost the App: the session ended (401), the App was published (a bare 403), or access ended
 * (404). A 403 that names a refusal is an ordinary failure.
 */
async function lostAccess(response: Response) {
  if (response.status === 401 || response.status === 404) return true;
  if (response.status !== 403) return false;
  const body = (await response
    .clone()
    .json()
    .catch(() => null)) as { code?: unknown } | null;
  return typeof body?.code !== "string";
}

export function RunningApp({ id, onShare }: { id: string; onShare: () => void }) {
  const [view, setShownView] = useState<Checklist>();
  const [updates, setUpdates] = useState(0);
  const latest = useRef<string>(undefined);
  /** The last title on screen. The App keeps its name after it closes. */
  const title = useRef<string>(undefined);
  const [access, setAccess] = useState<AppAccess>();
  const [error, setError] = useState("");
  const [refreshError, setRefreshError] = useState("");
  const [lost, setLost] = useState(false);
  const [pending, setPending] = useState(false);
  const [text, setText] = useState("");
  const reload = useRef(() => {});
  const shown = useRef(false);
  const section = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const focusHeading = useRef(false);
  const path = `/shell/api/apps/${id}`;
  const setView = useCallback((next: Checklist | undefined) => {
    latest.current = next && JSON.stringify(next);
    if (next) title.current = next.title;
    setShownView(next);
  }, []);
  const limit = view?.private ? 100 : 20;

  useEffect(() => {
    const controller = new AbortController();
    let watch: ReturnType<typeof liveViews.watch> | undefined;

    function lose() {
      watch?.stop();
      watch = undefined;
      controller.abort();
      // Focus inside the view would fall to the page when the view goes; it moves to the heading instead.
      focusHeading.current = section.current?.contains(document.activeElement) ?? false;
      setView(undefined);
      setLost(true);
    }

    async function failed(response?: Response) {
      const fallback = shown.current ? "No se pudo actualizar la lista." : "No se pudo abrir la app.";
      const show = shown.current ? setRefreshError : setError;
      show(response ? await failure(response, fallback) : fallback);
      return false;
    }

    // One load at a time. A `stale` during a load queues one more, so the last load always follows the last change.
    // After a failed load a `stale` waits, so a render that keeps failing does not reload in a loop.
    const loads = serialLoads(
      async () => {
        try {
          const live = watch?.live();
          const response = await fetch(live ? `${path}?live=${live}` : path, { signal: controller.signal });
          if (shown.current && (await lostAccess(response))) {
            lose();
            return true;
          }
          if (!response.ok) return await failed(response);
          const next = (await response.json()) as Checklist;
          // A reload that changes what is on screen came from someone else. Assistive tech hears it once.
          if (shown.current && JSON.stringify(next) !== latest.current) setUpdates((count) => count + 1);
          setView(next);
          // The first view replaces the error of an earlier failed load. Later ones keep the error of an action.
          if (!shown.current) setError("");
          setRefreshError("");
          shown.current = true;
          return true;
        } catch {
          if (!controller.signal.aborted) await failed();
          return false;
        }
      },
      () => !controller.signal.aborted,
    );

    reload.current = () => void loads.now();
    void fetch(`${path}/access`, { signal: controller.signal })
      .then(async (response) => {
        if (response.status === 404) {
          setError("App no disponible. No tienes permiso para verla o ya no existe.");
        } else if (response.status === 204) {
          // A preview refreshes when its state changes. A published App is served by its own origin instead.
          watch = liveViews.watch(id, { reload: loads.stale, lost: lose });
          await loads.now();
        } else if (response.ok) {
          setAccess(await response.json());
        } else {
          throw new Error();
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setError("No se pudo abrir la app.");
      });
    return () => {
      controller.abort();
      watch?.stop();
      reload.current = () => {};
      shown.current = false;
    };
  }, [id, path, setView]);

  useEffect(() => {
    if (lost && focusHeading.current) heading.current?.focus();
  }, [lost]);

  async function mutate(action: "toggle" | "add", body: Record<string, unknown>) {
    setPending(true);
    setError("");
    try {
      const response = await post(`${path}/${action}`, body);
      if (!response.ok) {
        // The view route tells whether access remains. When it does not, the App closes and this error goes with it.
        if (await lostAccess(response)) reload.current();
        setError(await failure(response, "No se pudo actualizar la lista."));
        return;
      }
      setView(await response.json());
      if (action === "add") setText("");
      // The view route renders again, so the live view reads what the person sees now.
      reload.current();
    } catch {
      setError("No se pudo actualizar la lista.");
    } finally {
      setPending(false);
    }
  }

  if (lost) {
    return (
      <section className="app-view" aria-labelledby="app-heading">
        <a href="/shell/apps">Volver a tus apps</a>
        <h1 id="app-heading" ref={heading} tabIndex={-1}>
          {title.current ?? "App"}
        </h1>
        <p role="alert">Ya no tienes acceso a esta app.</p>
      </section>
    );
  }

  return (
    <section ref={section} className="app-view" aria-labelledby="app-heading">
      <a href="/shell/apps">Volver a tus apps</a>
      <h1 id="app-heading">{view?.title ?? "App"}</h1>
      {view?.private ? (
        <p className="muted">App privada. Las apps con datos de fuentes no se pueden compartir.</p>
      ) : (
        (view || access) && (
          <button type="button" onClick={onShare}>
            Compartir como Blueprint
          </button>
        )
      )}
      {error && <p role="alert">{error}</p>}
      {refreshError && refreshError !== error && <p role="alert">{refreshError}</p>}
      <p className="ag-sr" role="status">
        {updates > 0 && <span key={updates}>La lista cambió.</span>}
      </p>
      {!view && !access && !error && <p role="status">Cargando app…</p>}
      {access && <AccessPanel path={`${path}/access`} access={access} onChange={setAccess} />}
      {view && (
        <>
          {view.items.length === 0 && <p className="muted">Todavía no hay tareas.</p>}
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

function AccessPanel({
  path,
  access,
  onChange,
}: {
  path: string;
  access: AppAccess;
  onChange: (access: AppAccess) => void;
}) {
  const [selected, setSelected] = useState(access.active ?? access.providers[0]?.id ?? "");
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const provider = access.providers.find(({ id }) => id === selected);
  const browserKey = `agos-link:${path}`;
  const refresh = async () => {
    const response = await fetch(path);
    if (!response.ok) throw new Error();
    onChange(await response.json());
  };

  useEffect(() => {
    const code = new URLSearchParams(window.location.hash.slice(1)).get("link");
    if (!code) return;
    window.history.replaceState(null, "", window.location.pathname);
    const [providerId, binding] = (sessionStorage.getItem(browserKey) ?? "").split(":");
    sessionStorage.removeItem(browserKey);
    setPending(true);
    void post(`${path}/complete`, { code, binding })
      .then(async (response) => {
        if (!response.ok) throw new Error();
        const latest = await fetch(path);
        if (!latest.ok) throw new Error();
        const settings = (await latest.json()) as AppAccess;
        onChange(settings);
        setSelected(
          settings.providers.find(({ id, linked }) => id === providerId && linked)?.id ??
            settings.active ??
            settings.providers[0]?.id ??
            "",
        );
        setNotice("Cuenta vinculada.");
      })
      .catch(() => setError("No se pudo confirmar la cuenta vinculada. Vuelve a iniciar la vinculación."))
      .finally(() => setPending(false));
  }, [browserKey, onChange, path]);

  async function update(action: "link" | "activate" | "restore" | "unlink") {
    setPending(true);
    setError("");
    setNotice("");
    try {
      const body: Record<string, unknown> = action === "restore" ? {} : { provider: selected };
      if (action === "link") {
        const binding = crypto.randomUUID();
        sessionStorage.setItem(browserKey, `${selected}:${binding}`);
        body.binding = binding;
      }
      const response = await post(`${path}/${action}`, body);
      if (!response.ok) throw new Error();
      if (action === "link") {
        window.location.assign((await response.json()).location);
        return;
      }
      await refresh();
      setNotice(action === "unlink" ? "Cuenta desvinculada." : "Inicio de sesión actualizado.");
    } catch {
      setError("No se pudo actualizar el acceso a la app.");
    } finally {
      setPending(false);
    }
  }

  return (
    <section aria-labelledby="app-access-heading">
      <h2 id="app-access-heading">Acceso a la app</h2>
      <a href={access.origin}>Abrir app</a>
      <p>
        Inicio de sesión:{" "}
        {access.alternate
          ? (access.providers.find(({ id }) => id === access.active)?.label ?? "Proveedor no disponible")
          : "Principal"}
        .
      </p>
      {access.providers.length === 0 ? (
        <p className="muted">No hay proveedores alternativos para esta app.</p>
      ) : (
        <>
          <label>
            Proveedor
            <select value={selected} disabled={pending} onChange={(event) => setSelected(event.target.value)}>
              {access.providers.map(({ id, label, linked }) => (
                <option key={id} value={id}>
                  {label}
                  {linked ? " (vinculado)" : ""}
                </option>
              ))}
            </select>
          </label>
          <div className="app-actions">
            <button
              type="button"
              disabled={pending || !provider || provider.linked}
              onClick={() => void update("link")}
            >
              Vincular cuenta
            </button>
            <button
              type="button"
              disabled={pending || !provider?.linked || access.active === selected}
              onClick={() => void update("activate")}
            >
              Activar
            </button>
            <button type="button" disabled={pending || !provider?.linked} onClick={() => void update("unlink")}>
              Desvincular
            </button>
          </div>
        </>
      )}
      {access.alternate && (
        <button type="button" disabled={pending} onClick={() => void update("restore")}>
          Volver al inicio de sesión principal
        </button>
      )}
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
