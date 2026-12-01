import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { AppSpec } from "../../agent/src/app-spec";
import { Artifact, Badge, Button, UiSurface, type UiSurfaceProps } from "./ui";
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

function checklist(items: string[]): UiSurfaceProps["surface"] {
  return { version: 1, blocks: [{ kind: "checklist", title: "Tareas", items }] };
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
      {!(draft.sourced && blocked) && <UiSurface surface={checklist(draft.spec.items)} />}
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

export function RunningApp({ id, onShare }: { id: string; onShare: () => void }) {
  const [view, setView] = useState<Checklist>();
  const [access, setAccess] = useState<AppAccess>();
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [text, setText] = useState("");
  const path = `/shell/api/apps/${id}`;
  const limit = view?.private ? 100 : 20;

  useEffect(() => {
    const controller = new AbortController();
    void fetch(`${path}/access`, { signal: controller.signal })
      .then(async (response) => {
        if (response.status === 404) {
          setError("App no disponible. No tienes permiso para verla o ya no existe.");
        } else if (response.status === 204) {
          const preview = await fetch(path, { signal: controller.signal });
          if (!preview.ok) throw new Error();
          setView(await preview.json());
        } else if (response.ok) {
          setAccess(await response.json());
        } else {
          throw new Error();
        }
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
      {!view && !access && !error && <p role="status">Cargando app…</p>}
      {access && <AccessPanel path={`${path}/access`} access={access} onChange={setAccess} />}
      {view && (
        <>
          {view.items.length === 0 && <p className="muted">Todavía no hay tareas.</p>}
          <UiSurface
            surface={checklist(view.items.map((item) => item.text))}
            checklist={{
              checked: view.items.map((item) => item.done),
              onToggle: (index, done) => void mutate("toggle", { index, done }),
              disabled: pending,
            }}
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
