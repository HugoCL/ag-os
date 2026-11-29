import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { Message, MessageContent } from "./message";

type Snapshot = { title: string; messages: { role: "user" | "assistant"; text: string }[] };
type Preview = { snapshot: Snapshot; version: string };
type Grant = { id: string; title: string; recipientEmail: string; createdAt: number; revokedAt: number | null };

const pagePath = (id: string) => `/shell/shared-chats/${id}`;
const apiPath = (id: string) => `/shell/api/shared-chats/${id}`;
const grantDate = new Intl.DateTimeFormat("es", { dateStyle: "short", timeStyle: "medium" });

function SnapshotTranscript({ snapshot }: { snapshot: Snapshot }) {
  return (
    <section className="transcript" aria-label="Mensajes de la copia">
      {snapshot.messages.map(({ role, text }, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: Snapshot messages are immutable and have no live IDs.
        <Message key={index} from={role}>
          <p className="eyebrow">{role === "user" ? "Usuario" : "Asistente"}</p>
          <MessageContent>{text}</MessageContent>
        </Message>
      ))}
    </section>
  );
}

async function errorMessage(response: Response, fallback: string): Promise<string> {
  const data = (await response.json().catch(() => null)) as { error?: string } | null;
  return data?.error ?? fallback;
}

export function ChatShareDialog({ chatId, onClose }: { chatId: string | undefined; onClose: () => void }) {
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

  const endpoint = chatId ? `/shell/api/chats/${chatId}/share` : "/shell/api/share-grants";
  const load = useCallback(
    async (signal?: AbortSignal) => {
      setFailure("");
      const fallback = "No se pudo cargar la información para compartir.";
      try {
        const response = await fetch(endpoint, { signal: signal ?? null });
        if (!response.ok) {
          const message = await errorMessage(response, fallback);
          if (!signal?.aborted) setFailure(message);
        } else if (chatId) {
          setPreview((await response.json()) as Preview);
        } else {
          setGrants(((await response.json()) as { grants: Grant[] }).grants);
        }
      } catch {
        if (!signal?.aborted) setFailure(fallback);
      }
    },
    [chatId, endpoint],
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
      setIssued(new URL(pagePath(id), window.location.origin).href);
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
      const response = await fetch(apiPath(id), { method: "DELETE" });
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
      <h2 id="share-heading">{chatId ? "Compartir chat" : "Accesos compartidos"}</h2>
      {failure && <p role="alert">{failure}</p>}
      {!failure && !preview && !grants && <p role="status">Cargando…</p>}
      {chatId && failure && !preview && (
        <button type="button" onClick={() => void load()}>
          Volver a comprobar
        </button>
      )}
      {preview && (
        <>
          <p>Se compartirá solo esta copia de texto. No incluye futuros mensajes ni acceso al chat original.</p>
          <div className="snapshot-preview">
            <h3>{preview.snapshot.title}</h3>
            <SnapshotTranscript snapshot={preview.snapshot} />
          </div>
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
          <p className="muted">Todavía no has compartido ningún chat.</p>
        ))}
      <form method="dialog">
        <button type="submit">{chatId && !issued ? "Cancelar" : "Cerrar"}</button>
      </form>
    </dialog>
  );
}

export function SharedChat({ id, loginPath }: { id: string; loginPath: string }) {
  const [view, setView] = useState<Snapshot | "loading" | "signed-out" | "denied" | "error">("loading");
  useEffect(() => {
    const controller = new AbortController();
    fetch(apiPath(id), { signal: controller.signal })
      .then(async (response) => {
        if (response.ok) setView((await response.json()) as Snapshot);
        else setView(response.status === 401 ? "signed-out" : response.status === 404 ? "denied" : "error");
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
          {view === "error" && <p role="alert">No se pudo cargar la copia compartida.</p>}
        </section>
      )}
      <a className="shared-chat-home" href="/shell">
        Ir a tus chats
      </a>
    </main>
  );
}
