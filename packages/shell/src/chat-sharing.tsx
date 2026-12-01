import { type FormEvent, type Ref, useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { AppSpec } from "../../agent/src/app-spec";
import {
  Alert,
  Badge,
  Button,
  Conversation,
  ConversationEmptyState,
  Dialog,
  Field,
  Input,
  Loader,
  Message,
  MessageContent,
  Response,
  Select,
  ShellFrame,
  Skeleton,
} from "./ui";
import "./sharing.css";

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

/** `ineligible` is the kernel's 409: the chat or app cannot be shared as it is, and the sentence says why. */
type Failure = { message: string; ineligible: boolean };

const failureOf = async (response: Response, fallback: string): Promise<Failure> => ({
  message: await errorMessage(response, fallback),
  ineligible: response.status === 409,
});

export function ShareDialog({ target, onClose }: { target: ShareTarget; onClose: () => void }) {
  const [preview, setPreview] = useState<Preview>();
  const [grants, setGrants] = useState<Grant[]>();
  const [failure, setFailure] = useState<Failure>();
  const [issued, setIssued] = useState("");
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const grantList = useRef<HTMLUListElement>(null);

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
      setFailure(undefined);
      const fallback = "No se pudo cargar la información para compartir.";
      try {
        const response = await fetch(endpoint, { signal: signal ?? null });
        if (!response.ok) {
          const failure = await failureOf(response, fallback);
          if (!signal?.aborted) setFailure(failure);
        } else if (id) {
          setPreview((await response.json()) as Preview);
        } else {
          setGrants(((await response.json()) as { grants: Grant[] }).grants);
        }
      } catch {
        if (!signal?.aborted) setFailure({ message: fallback, ineligible: false });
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
    setFailure(undefined);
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
        return setFailure(await failureOf(response, fallback));
      }
      const { id } = (await response.json()) as { id: string };
      flushSync(() => setIssued(new URL(`${sharedPath}/${id}`, window.location.origin).href));
      // The recipient field went away with its form; a person who sent from it lands on the link.
      if (document.activeElement === document.body) document.getElementById("share-link")?.focus();
    } catch {
      setFailure({ message: fallback, ineligible: false });
    } finally {
      setBusy(false);
    }
  }

  async function revoke(id: string) {
    setBusy(true);
    setFailure(undefined);
    try {
      const response = await fetch(`/shell/api/${blueprint ? "shared-blueprints" : "shared-chats"}/${id}`, {
        method: "DELETE",
      });
      if (!response.ok) throw new Error();
      // Revocar acceso goes away with the grant; focus stays on its row, which now says the access is revoked.
      flushSync(() =>
        setGrants((current) =>
          current?.map((grant) => (grant.id === id ? { ...grant, revokedAt: Date.now() } : grant)),
        ),
      );
      grantList.current?.querySelector<HTMLElement>(`[data-grant="${id}"]`)?.focus();
    } catch {
      setFailure({ message: "No se pudo revocar el acceso.", ineligible: false });
    } finally {
      setBusy(false);
    }
  }

  function copy() {
    void navigator.clipboard
      .writeText(issued)
      .then(() => setCopied(true))
      .catch(() => document.getElementById("share-link")?.focus());
  }

  return (
    <ShareDialogView
      kind={kind}
      sharing={Boolean(id)}
      preview={preview}
      grants={grants}
      failure={failure}
      issued={issued}
      copied={copied}
      busy={busy}
      grantList={grantList}
      onRecheck={() => void load()}
      onIssue={(event) => void issue(event)}
      onCopy={copy}
      onRevoke={(grant) => void revoke(grant)}
      onClose={onClose}
    />
  );
}

export type ShareDialogViewProps = {
  kind: ShareTarget["kind"];
  /** Sharing one chat or app, rather than listing the links already sent. */
  sharing: boolean;
  preview: Preview | undefined;
  grants: Grant[] | undefined;
  failure: Failure | undefined;
  issued: string;
  copied: boolean;
  busy: boolean;
  grantList?: Ref<HTMLUListElement>;
  onRecheck: () => void;
  onIssue: (event: FormEvent<HTMLFormElement>) => void;
  onCopy: () => void;
  onRevoke: (grant: string) => void;
  onClose: () => void;
};

const shareForm = "share-form";

/**
 * What the owner sees: what the copy includes, then the recipient, then one ink button that names the outcome.
 * Stateless, so every state renders under test.
 */
export function ShareDialogView({
  kind,
  sharing,
  preview,
  grants,
  failure,
  issued,
  copied,
  busy,
  grantList,
  onRecheck,
  onIssue,
  onCopy,
  onRevoke,
  onClose,
}: ShareDialogViewProps) {
  const blueprint = kind === "blueprint";
  const title = blueprint
    ? sharing
      ? "Compartir como Blueprint"
      : "Accesos a Blueprints"
    : sharing
      ? "Compartir chat"
      : "Accesos compartidos";
  const alert = failure && (
    <Alert
      role="alert"
      tone={failure.ineligible ? "warning" : "destructive"}
      title={failure.message}
      action={
        (sharing ? !preview : !grants) ? (
          <Button variant="outline" size="sm" onClick={onRecheck}>
            {sharing ? "Volver a comprobar" : "Reintentar"}
          </Button>
        ) : undefined
      }
    />
  );
  const outcome = issued ? (
    <Button key="outcome" icon="copy" onClick={onCopy}>
      Copiar enlace
    </Button>
  ) : (
    preview && (
      <Button key="outcome" type="submit" form={shareForm} aria-disabled={busy || undefined}>
        Crear enlace privado
      </Button>
    )
  );
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      size="lg"
      title={title}
      className="share-dialog"
      footer={
        <>
          <form method="dialog">
            <Button type="submit" variant="outline">
              {sharing && !issued ? "Cancelar" : "Cerrar"}
            </Button>
          </form>
          {outcome}
        </>
      }
    >
      {!failure && !preview && !grants && (
        <>
          <p className="ag-hint" role="status">
            Cargando…
          </p>
          <Skeleton height={sharing ? "9rem" : "3.5rem"} radius="var(--radius-lg)" />
        </>
      )}
      {!preview && alert}
      {preview && (
        <>
          {"spec" in preview ? (
            <div className="share-terms">
              <p>
                El destinatario podrá instalar una copia vacía en su propio espacio de trabajo. No se compartirán tus
                tareas ni tu historial.
              </p>
              <p>
                Si revocas el acceso, el destinatario no podrá ver el Blueprint ni instalar otra copia. Las copias ya
                instaladas seguirán funcionando.
              </p>
            </div>
          ) : (
            <div className="share-terms">
              <p>Se compartirá solo esta copia de texto. No incluye futuros mensajes ni acceso al chat original.</p>
              {preview.sources.length > 0 && (
                <Alert tone="warning">
                  <p>
                    Este chat leyó datos de estas fuentes. Solo podrá abrir la copia quien pueda leerlas directamente.
                    Si pierde ese acceso, no podrá volver a abrir la copia.
                  </p>
                  <ul aria-label="Fuentes del chat">
                    {preview.sources.map((label) => (
                      <li key={label}>{label}</li>
                    ))}
                  </ul>
                </Alert>
              )}
            </div>
          )}
          {/* biome-ignore lint/a11y/noNoninteractiveTabindex: the copy scrolls inside the dialog, and Safari does not focus a scroll container on its own. */}
          <section className="share-preview" aria-labelledby="share-preview-title" tabIndex={0}>
            <h3 className="ag-card-title" id="share-preview-title">
              {"spec" in preview ? preview.spec.title : preview.snapshot.title}
            </h3>
            {"spec" in preview ? (
              <BlueprintDetails spec={preview.spec} />
            ) : (
              <SnapshotTranscript snapshot={preview.snapshot} />
            )}
          </section>
          {alert}
          {!issued && (
            <form id={shareForm} onSubmit={onIssue}>
              <Field
                label="Correo del destinatario"
                hint="El destinatario debe haber iniciado sesión en tu organización."
              >
                <Input
                  id="share-email"
                  name="email"
                  type="text"
                  inputMode="email"
                  pattern=".+@.+"
                  required
                  maxLength={254}
                />
              </Field>
            </form>
          )}
        </>
      )}
      {issued && (
        <div className="share-issued">
          <p className="ag-hint" role="status">
            {copied ? "Enlace copiado." : "Envía este enlace al destinatario que elegiste."}
          </p>
          <Field label="Enlace privado">
            <Input id="share-link" value={issued} readOnly onFocus={(event) => event.currentTarget.select()} />
          </Field>
        </div>
      )}
      {grants &&
        (grants.length ? (
          <ul ref={grantList} className="share-grants">
            {grants.map((grant) => (
              <li key={grant.id} data-grant={grant.id} tabIndex={-1}>
                <div className="share-grant">
                  <strong>{grant.title}</strong>
                  <span>{grant.recipientEmail}</span>
                  <span className="ag-hint">
                    Creado el{" "}
                    <time dateTime={new Date(grant.createdAt).toISOString()}>{grantDate.format(grant.createdAt)}</time>
                    {" · Ref. "}
                    {grant.id.slice(0, 8)}
                  </span>
                </div>
                {grant.revokedAt ? (
                  <Badge>Acceso revocado</Badge>
                ) : (
                  <Button
                    variant="destructive"
                    size="sm"
                    aria-disabled={busy || undefined}
                    onClick={() => onRevoke(grant.id)}
                  >
                    Revocar acceso
                  </Button>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="ag-muted">
            {blueprint ? "Todavía no has compartido ningún Blueprint." : "Todavía no has compartido ningún chat."}
          </p>
        ))}
    </Dialog>
  );
}

function BlueprintDetails({ spec }: { spec: BlueprintSpec }) {
  return <p className="ag-hint">Lista de tareas vacía · Versión {spec.version}</p>;
}

/** The preset's logo and name, for the bar of a page that has no chat or app to name. */
export type Brand = { logo: string; name: string };

function BrandTitle({ brand }: { brand: Brand }) {
  return (
    <>
      <img className="ag-shell-logo" src={brand.logo} alt="" />
      {brand.name}
    </>
  );
}

function SignIn({ href }: { href: string }) {
  return (
    <a className="ag-btn ag-btn-default ag-btn-md" href={href}>
      Iniciar sesión
    </a>
  );
}

function Loading({ children }: { children: string }) {
  return (
    <p className="ag-loading">
      <Loader label={children} />
      <span aria-hidden="true">{children}</span>
    </p>
  );
}

function LoadFailed({ children, onRetry }: { children: string; onRetry: () => void }) {
  return (
    <Alert
      tone="destructive"
      title={children}
      action={
        <Button variant="outline" size="sm" onClick={onRetry}>
          Reintentar
        </Button>
      }
    />
  );
}

export function SharedBlueprint({ id, loginPath, brand }: { id: string; loginPath: string; brand: Brand }) {
  type Workspace = { id: string; name: string };
  const [view, setView] = useState<BlueprintSpec | "loading" | "signed-out" | "denied" | "error">("loading");
  const [attempt, setAttempt] = useState(0);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const path = `/shell/api/shared-blueprints/${id}`;

  // biome-ignore lint/correctness/useExhaustiveDependencies: Reintentar bumps `attempt` to load the Blueprint again.
  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    setView("loading");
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
  }, [path, attempt]);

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

  const loaded = typeof view === "object";
  return (
    <ShellFrame
      className="shared-page"
      title={loaded ? view.title : <BrandTitle brand={brand} />}
      actions={
        <a className="ag-btn ag-btn-ghost ag-btn-sm" href="/shell/apps">
          Ir a tus apps
        </a>
      }
    >
      {loaded ? (
        <section className="shared-blueprint" aria-label="Blueprint compartido">
          <p className="ag-label">Blueprint compartido</p>
          <BlueprintDetails spec={view} />
          <p>La copia tendrá sus propias tareas y no cambiará la app original.</p>
          <form className="shared-install" onSubmit={(event) => void install(event)}>
            {workspaces.length > 0 ? (
              <Field label="Espacio de trabajo">
                <Select
                  value={workspaceId ?? undefined}
                  disabled={busy}
                  onValueChange={(next) => {
                    setWorkspaceId(next);
                    setRequestId(crypto.randomUUID());
                  }}
                  options={workspaces.map(({ id, name }) => ({ value: id, label: name }))}
                />
              </Field>
            ) : (
              <p className="ag-hint">Se creará un espacio de trabajo para tu copia.</p>
            )}
            {failure && <Alert tone="destructive" title={failure} />}
            <Button type="submit" loading={busy} aria-disabled={busy || undefined}>
              {busy ? "Instalando…" : "Instalar copia"}
            </Button>
          </form>
        </section>
      ) : view === "loading" ? (
        <Loading>Cargando Blueprint…</Loading>
      ) : view === "signed-out" ? (
        <ConversationEmptyState
          eyebrow="Blueprint compartido"
          title={<em>Instala una copia de la app</em>}
          description="Inicia sesión para comprobar si tienes acceso a este Blueprint."
        >
          <SignIn href={`${loginPath}?next=${encodeURIComponent(`/shell/shared-blueprints/${id}`)}`} />
        </ConversationEmptyState>
      ) : view === "denied" ? (
        <ConversationEmptyState
          role="alert"
          eyebrow="Blueprint compartido"
          title={<em>Blueprint no disponible</em>}
          description="No tienes acceso a este Blueprint o se revocó el enlace. No puedes instalar otra copia."
        />
      ) : (
        <LoadFailed onRetry={() => setAttempt((count) => count + 1)}>No se pudo cargar el Blueprint.</LoadFailed>
      )}
    </ShellFrame>
  );
}

export function SharedChat({ id, loginPath, brand }: { id: string; loginPath: string; brand: Brand }) {
  const [view, setView] = useState<Snapshot | "loading" | "signed-out" | "denied" | "lapsed" | "error">("loading");
  const [attempt, setAttempt] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Reintentar bumps `attempt` to load the copy again.
  useEffect(() => {
    const controller = new AbortController();
    const failures: Record<number, typeof view> = { 401: "signed-out", 403: "lapsed", 404: "denied" };
    setView("loading");
    fetch(apiPath(id), { signal: controller.signal })
      .then(async (response) => {
        if (response.ok) setView((await response.json()) as Snapshot);
        else setView(failures[response.status] ?? "error");
      })
      .catch(() => {
        if (!controller.signal.aborted) setView("error");
      });
    return () => controller.abort();
  }, [id, attempt]);
  const loaded = typeof view === "object";
  return (
    <ShellFrame
      className="shared-page"
      title={loaded ? view.title : <BrandTitle brand={brand} />}
      actions={
        <a className="ag-btn ag-btn-ghost ag-btn-sm" href="/shell">
          Ir a tus chats
        </a>
      }
    >
      {loaded ? (
        <>
          <p className="ag-label">Chat compartido · Solo lectura</p>
          <SnapshotTranscript snapshot={view} />
        </>
      ) : view === "loading" ? (
        <Loading>Cargando copia compartida…</Loading>
      ) : view === "signed-out" ? (
        <ConversationEmptyState
          eyebrow={null}
          title={<em>Chat compartido</em>}
          description="Inicia sesión para comprobar si tienes acceso a este chat."
        >
          <SignIn href={`${loginPath}?next=${encodeURIComponent(pagePath(id))}`} />
        </ConversationEmptyState>
      ) : view === "denied" || view === "lapsed" ? (
        <ConversationEmptyState
          role="alert"
          eyebrow="Acceso denegado"
          title={<em>Chat compartido no disponible</em>}
          description={
            view === "denied"
              ? "No tienes acceso a esta copia o el enlace ya no está disponible."
              : "No tienes acceso a las fuentes de este contenido"
          }
        />
      ) : (
        <LoadFailed onRetry={() => setAttempt((count) => count + 1)}>No se pudo cargar la copia compartida.</LoadFailed>
      )}
    </ShellFrame>
  );
}
