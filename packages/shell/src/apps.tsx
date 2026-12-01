import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { type AppSpec, composeChecklist, type SalesSnapshot } from "../../agent/src/app-spec";
import { type Checklist, canAdd } from "./app-view.ts";
import { Composition, type CompositionView } from "./composition";
import { liveViews, lostAccess, serialLoads } from "./live.ts";
import { Alert, AppCard, Artifact, Badge, Button, Card, Field, Icon, Input, Select, Skeleton, UiSurface } from "./ui";
import "./apps.css";

export type AppSummary = { id: string; name: string; private?: true };
export type AppDraft = {
  id: string;
  state: "previewed" | "cancelled" | "confirmed";
  spec: AppSpec;
  appId: string | null;
  sourced?: true;
  snapshot?: SalesSnapshot;
};

type AppAccess = {
  origin: string;
  alternate: boolean;
  active: string | null;
  providers: { id: string; label: string; linked: boolean }[];
};

/** The kernel's 409 codes for a draft whose sources forbid an app, in the words the panel uses. */
const refusals = new Map([
  ["source_restricted", "Este chat usó fuentes externas; no se puede crear la app."],
  ["source_unavailable", "La selección de la fuente ya no está disponible."],
]);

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
  const cancelButton = useRef<HTMLButtonElement>(null);
  const createButton = useRef<HTMLButtonElement>(null);
  const blocked =
    confirmationRefused ||
    (draft.spec.version === 2
      ? externallySourced && !draft.snapshot
      : draft.sourced
        ? draft.spec.items.length === 0
        : externallySourced);

  async function decide(action: "confirm" | "cancel") {
    setPending(true);
    setError("");
    try {
      const response = await post(`/shell/api/drafts/${draft.id}/${action}`);
      if (action === "confirm" && response.status === 409) {
        const refusal = refusals.get(((await response.json()) as { code?: string }).code ?? "");
        if (refusal) {
          // Crear app goes away. If it still had focus, Cancelar borrador is the decision left; focus that moved on
          // since the press, such as into the composer, stays where it is.
          const hadFocus = document.activeElement === createButton.current;
          flushSync(() => {
            setConfirmationRefused(true);
            setError(refusal);
          });
          if (hadFocus) cancelButton.current?.focus();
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
    <Artifact
      className="ag-draft"
      titleId="app-draft-heading"
      title={draft.spec.title}
      badge={<Badge tone="signal">Borrador</Badge>}
      description="Solo lectura. No se ha creado ninguna app."
      actions={
        <Button variant="ghost" size="sm" className="ag-draft-back" onClick={onBack}>
          Volver al chat
        </Button>
      }
      footer={
        <>
          {error && (
            <p className="ag-error" role="alert">
              {error}
            </p>
          )}
          <Button
            ref={cancelButton}
            variant="outline"
            aria-disabled={pending || undefined}
            onClick={() => void decide("cancel")}
          >
            Cancelar borrador
          </Button>
          {!blocked && (
            <Button ref={createButton} aria-disabled={pending || undefined} onClick={() => void decide("confirm")}>
              Crear app
            </Button>
          )}
        </>
      }
    >
      <p className="ag-hint" role="status">
        {draft.spec.version === 2
          ? draft.snapshot
            ? "La app usará una fuente autorizada que podrás actualizar."
            : "Revisa los componentes antes de crear la app."
          : draft.sourced
            ? blocked
              ? "La selección de la fuente ya no está disponible."
              : "Solo estas filas se copiarán a tu app privada."
            : blocked
              ? "Este chat usó fuentes externas; no se puede crear la app."
              : "Revisa la lista antes de crear la app."}
      </p>
      {!(draft.sourced && blocked) && (
        <Composition
          spec={draft.spec.version === 2 ? draft.spec : composeChecklist(draft.spec.title, draft.spec.items)}
          snapshot={draft.snapshot ?? null}
        />
      )}
    </Artifact>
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
    <section ref={section} className="app-list-view" aria-label="Apps" tabIndex={-1}>
      {failed ? (
        <Alert
          tone="destructive"
          title="No se pudieron cargar las apps."
          action={
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                // Reintentar goes away while the list loads; focus waits on the list's section.
                section.current?.focus();
                onRetry();
              }}
            >
              Reintentar
            </Button>
          }
        />
      ) : (
        !apps && (
          <>
            <p className="ag-hint" role="status">
              Cargando apps…
            </p>
            <div className="app-list-skeleton">
              <Skeleton height="4.75rem" radius="var(--radius-lg)" />
              <Skeleton height="4.75rem" radius="var(--radius-lg)" />
            </div>
          </>
        )
      )}
      {apps &&
        (apps.length === 0 ? (
          <p className="ag-muted">Aún no tienes apps.</p>
        ) : (
          <ul className="app-list">
            {apps.map((app) => (
              <li key={app.id}>
                <AppCard name={app.name} href={`/shell/apps/${app.id}`} sourced={app.private ?? false} />
              </li>
            ))}
          </ul>
        ))}
      {apps && onCreate && (
        <Button icon="plus" onClick={onCreate}>
          Crear app
        </Button>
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

export function RunningApp({
  id,
  onShare,
  onLoad,
}: {
  id: string;
  onShare: () => void;
  onLoad: (app: { id: string; title: string }) => void;
}) {
  const [legacy, setLegacy] = useState(false);
  const [view, setView] = useState<CompositionView>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const path = `/shell/api/compositions/${id}`;
  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(path, { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (response.status === 404) return setLegacy(true);
        if (!response.ok) {
          setError((await response.json()).error ?? "No se pudo abrir la app.");
          return;
        }
        const next = (await response.json()) as CompositionView;
        setView(next);
        onLoad({ id, title: next.spec.title });
      } catch {
        if (!controller.signal.aborted) setError("No se pudo abrir la app.");
      }
    })();
    return () => controller.abort();
  }, [id, path, onLoad]);

  async function act(action: "add" | "toggle" | "setStatus" | "refresh", body: Record<string, unknown> = {}) {
    if (pending) return false;
    setPending(true);
    setError("");
    try {
      const response = await post(`${path}/${action}`, body);
      if (!response.ok) {
        if (response.status === 403 || response.status === 401) setView(undefined);
        setError((await response.json().catch(() => null))?.error ?? "No se pudo actualizar la app.");
        return false;
      }
      setView((await response.json()) as CompositionView);
      return true;
    } catch {
      setError("No se pudo actualizar la app.");
      return false;
    } finally {
      setPending(false);
    }
  }
  if (legacy) return <LegacyRunningApp id={id} onShare={onShare} onLoad={onLoad} />;
  return (
    <section className="app-view">
      {error && <Alert tone="destructive" title={error} />}
      {!view && !error && <Skeleton />}
      {view && (
        <>
          <header className="composition-header">
            <h1>{view.spec.title}</h1>
            {view.snapshot && (
              <Button disabled={pending} onClick={() => void act("refresh")}>
                Actualizar
              </Button>
            )}
          </header>
          <Composition {...view} act={act} pending={pending} />
        </>
      )}
    </section>
  );
}

function LegacyRunningApp({
  id,
  onShare,
  onLoad,
}: {
  id: string;
  onShare: () => void;
  /** The app's own title, once it loads, for the bar. */
  onLoad: (app: { id: string; title: string }) => void;
}) {
  const [view, setShownView] = useState<Checklist>();
  const [updates, setUpdates] = useState(0);
  const latest = useRef<string>(undefined);
  /** The last title on screen. The App keeps its name after it closes. */
  const title = useRef<string>(undefined);
  const [access, setAccess] = useState<AppAccess>();
  /** Why the App did not open: it is gone, or its first load failed with this text. */
  const [unavailable, setUnavailable] = useState<"missing" | { failed: string }>();
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");
  const [refreshError, setRefreshError] = useState("");
  const [lost, setLost] = useState(false);
  const [pending, setPending] = useState(false);
  const [text, setText] = useState("");
  const reload = useRef(() => {});
  const shown = useRef(false);
  const section = useRef<HTMLElement>(null);
  const focusSection = useRef(false);
  const path = `/shell/api/apps/${id}`;
  const setView = useCallback((next: Checklist | undefined) => {
    latest.current = next && JSON.stringify(next);
    if (next) title.current = next.title;
    setShownView(next);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Reintentar bumps `attempt` to load the app again.
  useEffect(() => {
    const controller = new AbortController();
    let watch: ReturnType<typeof liveViews.watch> | undefined;
    setUnavailable(undefined);

    function lose() {
      watch?.stop();
      watch = undefined;
      controller.abort();
      // Focus inside the view would fall to the page when the view goes; it moves to the view's section instead.
      focusSection.current = section.current?.contains(document.activeElement) ?? false;
      setView(undefined);
      setLost(true);
    }

    async function failed(response?: Response) {
      if (shown.current) {
        const fallback = "No se pudo actualizar la lista.";
        setRefreshError(response ? await failure(response, fallback) : fallback);
      } else {
        const fallback = "No se pudo abrir la app.";
        setUnavailable({ failed: response ? await failure(response, fallback) : fallback });
      }
      return false;
    }

    // One load at a time. A `stale` during a load queues one more, so the last load always follows the last change.
    // After a failed load a `stale` waits, so a render that keeps failing does not reload in a loop.
    const loads = serialLoads(
      async () => {
        try {
          const live = watch?.live();
          const response = await fetch(live ? `${path}?live=${live}` : path, { signal: controller.signal });
          if (await lostAccess(response)) {
            lose();
            return true;
          }
          if (!response.ok) return await failed(response);
          const next = (await response.json()) as Checklist;
          // A reload that changes what is on screen came from someone else. Assistive tech hears it once.
          if (shown.current && JSON.stringify(next) !== latest.current) setUpdates((count) => count + 1);
          setView(next);
          onLoad({ id, title: next.title });
          // The first view replaces the failure of an earlier load.
          setUnavailable(undefined);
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
          setUnavailable("missing");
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
        if (!controller.signal.aborted) setUnavailable({ failed: "No se pudo abrir la app." });
      });
    return () => {
      controller.abort();
      watch?.stop();
      reload.current = () => {};
      shown.current = false;
    };
  }, [id, path, attempt, onLoad, setView]);

  useEffect(() => {
    if (lost && focusSection.current) section.current?.focus();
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

  const back = (
    <a className="ag-btn ag-btn-ghost ag-btn-sm app-back" href="/shell/apps">
      Volver a tus apps
    </a>
  );

  if (lost) {
    return (
      <section ref={section} className="app-view" aria-label={title.current ?? "App"} tabIndex={-1}>
        {back}
        <Alert tone="destructive" title="Ya no tienes acceso a esta app." />
      </section>
    );
  }

  const loading = !view && !access && !unavailable;
  return (
    <section ref={section} className="app-view" aria-label={title.current ?? "App"} tabIndex={-1}>
      {back}
      {view?.private ? (
        <Alert tone="warning" title="App privada. Las apps con datos de fuentes no se pueden compartir." />
      ) : (
        (view || access) && (
          <Button variant="outline" icon="share-2" onClick={onShare}>
            Compartir como Blueprint
          </Button>
        )
      )}
      {unavailable === "missing" && (
        <Alert tone="destructive" title="App no disponible. No tienes permiso para verla o ya no existe." />
      )}
      {typeof unavailable === "object" && (
        <Alert
          tone="destructive"
          title={unavailable.failed}
          action={
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                // Reintentar goes away while the app loads; focus waits on the view's section.
                section.current?.focus();
                setAttempt((count) => count + 1);
              }}
            >
              Reintentar
            </Button>
          }
        />
      )}
      {error && <Alert tone="destructive" title={error} />}
      {refreshError && refreshError !== error && <Alert tone="destructive" title={refreshError} />}
      <p className="ag-sr" role="status">
        {updates > 0 && <span key={updates}>La lista cambió.</span>}
      </p>
      {loading && (
        <>
          <p className="ag-hint" role="status">
            Cargando app…
          </p>
          <div className="app-skeleton">
            <Skeleton width="40%" />
            <Skeleton />
            <Skeleton />
          </div>
        </>
      )}
      {access && <AccessPanel path={`${path}/access`} access={access} onChange={setAccess} />}
      {view && (
        <>
          {view.items.length === 0 && <p className="ag-muted">Todavía no hay tareas.</p>}
          <UiSurface
            checklist={{ title: "Tareas", items: view.items }}
            onToggle={(index, done) => void mutate("toggle", { index, done })}
            disabled={pending}
          />
          {canAdd(view) ? (
            <form
              className="app-add"
              onSubmit={(event) => {
                event.preventDefault();
                if (!pending && text.trim()) void mutate("add", { text });
              }}
            >
              <Input
                aria-label="Nueva tarea"
                placeholder="Nueva tarea"
                maxLength={120}
                value={text}
                onChange={(event) => setText(event.target.value)}
              />
              <Button type="submit" aria-disabled={pending || !text.trim() || undefined}>
                Añadir
              </Button>
            </form>
          ) : (
            <p className="ag-muted">La lista llegó al límite de {view.capacity} tareas.</p>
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
    // The entry keeps its state, which numbers it for the Shell's history guard.
    window.history.replaceState(window.history.state, "", window.location.pathname);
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

  const label = access.alternate
    ? (access.providers.find(({ id }) => id === access.active)?.label ?? "Proveedor no disponible")
    : "Principal";
  const busy = pending || undefined;
  return (
    <Card
      className="app-access"
      aria-labelledby="app-access-heading"
      title={<span id="app-access-heading">Acceso a la app</span>}
      description={`Inicio de sesión: ${label}.`}
      action={
        <a className="ag-btn ag-btn-outline ag-btn-sm" href={access.origin}>
          <Icon name="external-link" />
          Abrir app
        </a>
      }
    >
      {access.providers.length === 0 ? (
        <p className="ag-muted">No hay proveedores alternativos para esta app.</p>
      ) : (
        <>
          <Field label="Proveedor">
            <Select
              value={selected}
              disabled={pending}
              onValueChange={setSelected}
              options={access.providers.map(({ id, label, linked }) => ({
                value: id,
                label: `${label}${linked ? " (vinculado)" : ""}`,
              }))}
            />
          </Field>
          <div className="app-access-actions">
            <Button
              variant="outline"
              aria-disabled={busy || !provider || provider.linked || undefined}
              onClick={() => void update("link")}
            >
              Vincular cuenta
            </Button>
            <Button
              aria-disabled={busy || !provider?.linked || access.active === selected || undefined}
              onClick={() => void update("activate")}
            >
              Activar
            </Button>
            <Button
              variant="outline"
              aria-disabled={busy || !provider?.linked || undefined}
              onClick={() => void update("unlink")}
            >
              Desvincular
            </Button>
          </div>
        </>
      )}
      {access.alternate && (
        <Button variant="outline" aria-disabled={busy} onClick={() => void update("restore")}>
          Volver al inicio de sesión principal
        </Button>
      )}
      {notice && <Alert tone="success" title={notice} />}
      {error && <Alert tone="destructive" title={error} />}
    </Card>
  );
}
