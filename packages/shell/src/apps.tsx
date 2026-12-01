import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { AppSpec } from "../../agent/src/app-spec";
import { Alert, AppCard, Artifact, Badge, Button, Card, Field, Icon, Input, Select, Skeleton, UiSurface } from "./ui";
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
  const blocked = confirmationRefused || (draft.sourced ? draft.spec.items.length === 0 : externallySourced);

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
        {draft.sourced
          ? blocked
            ? "La selección de la fuente ya no está disponible."
            : "Solo estas filas se copiarán a tu app privada."
          : blocked
            ? "Este chat usó fuentes externas; no se puede crear la app."
            : "Revisa la lista antes de crear la app."}
      </p>
      {!(draft.sourced && blocked) && (
        <UiSurface checklist={{ title: "Tareas", items: draft.spec.items.map((text) => ({ text })) }} />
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

export function RunningApp({
  id,
  onShare,
  onLoad,
}: {
  id: string;
  onShare: () => void;
  /** The app's own title, once it loads, for the bar. */
  onLoad: (app: { id: string; title: string }) => void;
}) {
  const [view, setView] = useState<Checklist>();
  const [access, setAccess] = useState<AppAccess>();
  const [unavailable, setUnavailable] = useState<"missing" | "failed">();
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [text, setText] = useState("");
  const path = `/shell/api/apps/${id}`;
  const limit = view?.private ? 100 : 20;

  // biome-ignore lint/correctness/useExhaustiveDependencies: Reintentar bumps `attempt` to load the app again.
  useEffect(() => {
    const controller = new AbortController();
    setUnavailable(undefined);
    void fetch(`${path}/access`, { signal: controller.signal })
      .then(async (response) => {
        if (response.status === 404) {
          setUnavailable("missing");
        } else if (response.status === 204) {
          const preview = await fetch(path, { signal: controller.signal });
          if (!preview.ok) throw new Error();
          const checklist = (await preview.json()) as Checklist;
          setView(checklist);
          onLoad({ id, title: checklist.title });
        } else if (response.ok) {
          setAccess(await response.json());
        } else {
          throw new Error();
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setUnavailable("failed");
      });
    return () => controller.abort();
  }, [path, attempt, id, onLoad]);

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

  const loading = !view && !access && !unavailable;
  return (
    <div className="app-view">
      <a className="ag-btn ag-btn-ghost ag-btn-sm app-back" href="/shell/apps">
        Volver a tus apps
      </a>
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
      {unavailable === "failed" && (
        <Alert
          tone="destructive"
          title="No se pudo abrir la app."
          action={
            <Button variant="outline" size="sm" onClick={() => setAttempt((count) => count + 1)}>
              Reintentar
            </Button>
          }
        />
      )}
      {error && <Alert tone="destructive" title={error} />}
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
          {view.items.length < limit ? (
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
            <p className="ag-muted">La lista llegó al límite de {limit} tareas.</p>
          )}
        </>
      )}
    </div>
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
