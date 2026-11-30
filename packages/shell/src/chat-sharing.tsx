import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import type { AppSpec } from "../../agent/src/app-spec";
import { Conversation, Message, MessageContent, Response } from "./ui";

type Snapshot = { title: string; messages: { role: "user" | "assistant"; text: string }[] };
type BlueprintSpec = Pick<AppSpec, "version" | "kind" | "title">;
type Preview = ({ snapshot: Snapshot; sources: string[] } | { spec: BlueprintSpec }) & { version: string };
type Grant = { id: string; title: string; recipientEmail: string; createdAt: number; revokedAt: number | null };
export type ShareTarget = { kind: "chat" | "blueprint"; id?: string };

const pagePath = (id: string) => `/shell/shared-chats/${id}`;
const apiPath = (id: string) => `/shell/api/shared-chats/${id}`;
const grantDate = new Intl.DateTimeFormat("es", { dateStyle: "short", timeStyle: "medium" });

function SnapshotTranscript({ snapshot }: { snapshot: Snapshot }) {
  return (
    <Conversation label="Mensajes de la copia">
      {snapshot.messages.map(({ role, text }, index) =>
        role === "user" ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: Snapshot messages are immutable and have no live IDs.
          <Message key={index} from="user" name="Usuario">
            <MessageContent className="ag-plain">{text}</MessageContent>
          </Message>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: Snapshot messages are immutable and have no live IDs.
          <Message key={index} from="assistant">
            <MessageContent>
              <Response>{text}</Response>
            </MessageContent>
          </Message>
        ),
      )}
    </Conversation>
  );
}

async function errorMessage(response: Response, fallback: string): Promise<string> {
  const data = (await response.json().catch(() => null)) as { error?: string } | null;
  return data?.error ?? fallback;
}

export function ShareDialog({ target, onClose }: { target: ShareTarget; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [preview, setPreview] = useState<Preview>();
  const [grants, setGrants] = useState<Grant[]>();
  const [failure, setFailure] = useState("");
  const [issued, setIssued] = useState("");
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  const { id, kind } = target;
  const blueprint = kind === "blueprint";
  const sharedPath = blueprint ? "/shell/shared-blueprints" : "/shell/shared-chats";
  const endpoint = blueprint
    ? id
      ? `/shell/api/apps/${id}/blueprint`
      : "/shell/api/blueprint-grants"
    : id
      ? `/shell/api/chats/${id}/share`
      : "/shell/api/share-grants";
  const load = useCallback(
    async (signal?: AbortSignal) => {
      setFailure("");
      const fallback = "No se pudo cargar la información para compartir.";
      try {
        const response = await fetch(endpoint, { signal: signal ?? null });
        if (!response.ok) {
          const message = await errorMessage(response, fallback);
          if (!signal?.aborted) setFailure(message);
        } else if (id) {
          setPreview((await response.json()) as Preview);
        } else {
          setGrants(((await response.json()) as { grants: Grant[] }).grants);
        }
      } catch {
        if (!signal?.aborted) setFailure(fallback);
      }
    },
    [id, endpoint],
  );
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  async function issue(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!preview || busy) return;
    setBusy(true);
    setFailure("");
    const email = String(new FormData(event.currentTarget).get("email") ?? "").trim();
    const fallback = "No se pudo crear el enlace.";
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, version: preview.version }),
      });
      if (!response.ok) {
        if (response.status === 409) setPreview(undefined);
        return setFailure(await errorMessage(response, fallback));
      }
      const { id } = (await response.json()) as { id: string };
      setIssued(new URL(`${sharedPath}/${id}`, window.location.origin).href);
    } catch {
      setFailure(fallback);
    } finally {
      setBusy(false);
    }
  }

  async function revoke(id: string) {
    setBusy(true);
    setFailure("");
    try {
      const response = await fetch(`/shell/api/${blueprint ? "shared-blueprints" : "shared-chats"}/${id}`, {
        method: "DELETE",
      });
      if (!response.ok) throw new Error();
      setGrants((current) => current?.map((grant) => (grant.id === id ? { ...grant, revokedAt: Date.now() } : grant)));
    } catch {
      setFailure("No se pudo revocar el acceso.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog ref={dialog} className="settings share-dialog" onClose={onClose} aria-labelledby="share-heading">
      <h2 id="share-heading">
        {blueprint
          ? id
            ? "Compartir como Blueprint"
            : "Accesos a Blueprints"
          : id
            ? "Compartir chat"
            : "Accesos compartidos"}
      </h2>
      {failure && <p role="alert">{failure}</p>}
      {!failure && !preview && !grants && <p role="status">Cargando…</p>}
      {id && failure && !preview && (
        <button type="button" onClick={() => void load()}>
          Volver a comprobar
        </button>
      )}
      {preview && (
        <>
          {"spec" in preview ? (
            <>
              <p>
                El destinatario podrá instalar una copia vacía en su propio espacio de trabajo. No se compartirán tus
                tareas ni tu historial.
              </p>
              <p>
                Si revocas el acceso, el destinatario no podrá ver el Blueprint ni instalar otra copia. Las copias ya
                instaladas seguirán funcionando.
              </p>
              <div className="snapshot-preview">
                <h3>{preview.spec.title}</h3>
                <BlueprintDetails spec={preview.spec} />
              </div>
            </>
          ) : (
            <>
              <p>Se compartirá solo esta copia de texto. No incluye futuros mensajes ni acceso al chat original.</p>
              {preview.sources.length > 0 && (
                <>
                  <p>
                    Este chat leyó datos de estas fuentes. Solo podrá abrir la copia quien pueda leerlas directamente.
                    Si pierde ese acceso, no podrá volver a abrir la copia.
                  </p>
                  <ul aria-label="Fuentes del chat">
                    {preview.sources.map((label) => (
                      <li key={label}>{label}</li>
                    ))}
                  </ul>
                </>
              )}
              <div className="snapshot-preview">
                <h3>{preview.snapshot.title}</h3>
                <SnapshotTranscript snapshot={preview.snapshot} />
              </div>
            </>
          )}
          {!issued && (
            <form onSubmit={(event) => void issue(event)} className="share-form">
              <label htmlFor="share-email">Correo del destinatario</label>
              <input
                id="share-email"
                name="email"
                type="text"
                inputMode="email"
                pattern=".+@.+"
                required
                maxLength={254}
              />
              <small>El destinatario debe haber iniciado sesión en tu organización.</small>
              <button type="submit" className="primary" disabled={busy}>
                Crear enlace privado
              </button>
            </form>
          )}
        </>
      )}
      {issued && (
        <div className="share-form">
          <p role="status">{copied ? "Enlace copiado." : "Envía este enlace al destinatario que elegiste."}</p>
          <label htmlFor="share-link">Enlace privado</label>
          <input id="share-link" value={issued} readOnly onFocus={(event) => event.currentTarget.select()} />
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard
                .writeText(issued)
                .then(() => setCopied(true))
                .catch(() => {
                  document.getElementById("share-link")?.focus();
                });
            }}
          >
            Copiar enlace
          </button>
        </div>
      )}
      {grants &&
        (grants.length ? (
          <ul className="share-grants">
            {grants.map((grant) => (
              <li key={grant.id}>
                <strong>{grant.title}</strong>
                <span>{grant.recipientEmail}</span>
                <small className="muted">
                  Creado el{" "}
                  <time dateTime={new Date(grant.createdAt).toISOString()}>{grantDate.format(grant.createdAt)}</time>
                  {" · Ref. "}
                  {grant.id.slice(0, 8)}
                </small>
                {grant.revokedAt ? (
                  <span className="muted">Acceso revocado</span>
                ) : (
                  <button type="button" disabled={busy} onClick={() => void revoke(grant.id)}>
                    Revocar acceso
                  </button>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">
            {blueprint ? "Todavía no has compartido ningún Blueprint." : "Todavía no has compartido ningún chat."}
          </p>
        ))}
      <form method="dialog">
        <button type="submit">{id && !issued ? "Cancelar" : "Cerrar"}</button>
      </form>
    </dialog>
  );
}

function BlueprintDetails({ spec }: { spec: BlueprintSpec }) {
  return <p className="muted">Lista de tareas vacía · Versión {spec.version}</p>;
}

export function SharedBlueprint({ id, loginPath }: { id: string; loginPath: string }) {
  type Workspace = { id: string; name: string };
  const [view, setView] = useState<BlueprintSpec | "loading" | "signed-out" | "denied" | "error">("loading");
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const path = `/shell/api/shared-blueprints/${id}`;

  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    void fetch(path, options)
      .then(async (response) => {
        if (!response.ok) {
          setView(response.status === 401 ? "signed-out" : response.status === 404 ? "denied" : "error");
          return;
        }
        const { spec } = (await response.json()) as { spec: BlueprintSpec };
        const list = await fetch("/shell/api/workspaces", options);
        if (list.status === 401) return setView("signed-out");
        if (!list.ok) throw new Error();
        const { workspaces } = (await list.json()) as { workspaces: Workspace[] };
        setWorkspaces(workspaces);
        setWorkspaceId(workspaces[0]?.id ?? null);
        setView(spec);
      })
      .catch(() => {
        if (!controller.signal.aborted) setView("error");
      });
    return () => controller.abort();
  }, [path]);

  async function install(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setFailure("");
    const fallback = "No se pudo instalar la app.";
    try {
      const response = await fetch(`${path}/install`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceId, requestId }),
      });
      if (response.status === 401) return setView("signed-out");
      if (response.status === 404) return setView("denied");
      if (!response.ok) return setFailure(await errorMessage(response, fallback));
      const { appId } = (await response.json()) as { appId: string };
      window.location.assign(`/shell/apps/${appId}`);
    } catch {
      setFailure(fallback);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="shared-chat">
      <section className="empty">
        <p className="eyebrow">Blueprint compartido</p>
        {typeof view === "object" ? (
          <>
            <h1>{view.title}</h1>
            <BlueprintDetails spec={view} />
            <p>La copia tendrá sus propias tareas y no cambiará la app original.</p>
            <form className="share-form" onSubmit={(event) => void install(event)}>
              {workspaces.length > 0 ? (
                <label>
                  Espacio de trabajo
                  <select
                    value={workspaceId ?? ""}
                    disabled={busy}
                    onChange={(event) => {
                      setWorkspaceId(event.target.value);
                      setRequestId(crypto.randomUUID());
                    }}
                  >
                    {workspaces.map(({ id, name }) => (
                      <option key={id} value={id}>
                        {name}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <small>Se creará un espacio de trabajo para tu copia.</small>
              )}
              <button type="submit" className="primary" disabled={busy}>
                {busy ? "Instalando…" : "Instalar copia"}
              </button>
              {failure && <p role="alert">{failure}</p>}
            </form>
          </>
        ) : view === "loading" ? (
          <p role="status">Cargando Blueprint…</p>
        ) : view === "signed-out" ? (
          <>
            <h1>Instala una copia de la app</h1>
            <p>Inicia sesión para comprobar si tienes acceso a este Blueprint.</p>
            <a className="primary" href={`${loginPath}?next=${encodeURIComponent(`/shell/shared-blueprints/${id}`)}`}>
              Iniciar sesión
            </a>
          </>
        ) : view === "denied" ? (
          <div role="alert">
            <h1>Blueprint no disponible</h1>
            <p>No tienes acceso a este Blueprint o se revocó el enlace. No puedes instalar otra copia.</p>
          </div>
        ) : (
          <p role="alert">No se pudo cargar el Blueprint.</p>
        )}
      </section>
      <a className="shared-chat-home" href="/shell/apps">
        Ir a tus apps
      </a>
    </main>
  );
}
export function SharedChat({ id, loginPath }: { id: string; loginPath: string }) {
  const [view, setView] = useState<Snapshot | "loading" | "signed-out" | "denied" | "lapsed" | "error">("loading");
  useEffect(() => {
    const controller = new AbortController();
    const failures: Record<number, typeof view> = { 401: "signed-out", 403: "lapsed", 404: "denied" };
    fetch(apiPath(id), { signal: controller.signal })
      .then(async (response) => {
        if (response.ok) setView((await response.json()) as Snapshot);
        else setView(failures[response.status] ?? "error");
      })
      .catch(() => {
        if (!controller.signal.aborted) setView("error");
      });
    return () => controller.abort();
  }, [id]);
  return (
    <main className="shared-chat">
      {typeof view === "object" ? (
        <div className="conversation">
          <p className="eyebrow">Chat compartido · Solo lectura</p>
          <h1>{view.title}</h1>
          <SnapshotTranscript snapshot={view} />
        </div>
      ) : (
        <section className="empty">
          {view === "loading" && <p role="status">Cargando copia compartida…</p>}
          {view === "signed-out" && (
            <>
              <h1>Chat compartido</h1>
              <p>Inicia sesión para comprobar si tienes acceso a este chat.</p>
              <a className="primary" href={`${loginPath}?next=${encodeURIComponent(pagePath(id))}`}>
                Iniciar sesión
              </a>
            </>
          )}
          {view === "denied" && (
            <div role="alert">
              <p className="eyebrow">Acceso denegado</p>
              <h1>Chat compartido no disponible</h1>
              <p className="muted">No tienes acceso a esta copia o el enlace ya no está disponible.</p>
            </div>
          )}
          {view === "lapsed" && (
            <div role="alert">
              <p className="eyebrow">Acceso denegado</p>
              <h1>Chat compartido no disponible</h1>
              <p className="muted">No tienes acceso a las fuentes de este contenido</p>
            </div>
          )}
          {view === "error" && <p role="alert">No se pudo cargar la copia compartida.</p>}
        </section>
      )}
      <a className="shared-chat-home" href="/shell">
        Ir a tus chats
      </a>
    </main>
  );
}
