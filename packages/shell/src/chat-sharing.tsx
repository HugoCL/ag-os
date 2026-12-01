import { type FormEvent, type ReactNode, type Ref, useCallback, useEffect, useRef, useState } from "react";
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

/** Sharing one chat or app: its preview loads, the owner names a recipient, and a private link comes back. */
export type LinkState =
  | { step: "loading" }
  | { step: "unavailable"; failure: Failure }
  | { step: "recipient"; preview: Preview; sending: boolean; failure?: Failure }
  | { step: "issued"; preview: Preview; link: string; copied: boolean };

/** The links already sent, each revocable until it is revoked. */
export type GrantsState =
  | { step: "loading" }
  | { step: "failed"; failure: Failure }
  | { step: "listed"; grants: Grant[]; revoking: boolean; failure?: Failure };
type Listed = Extract<GrantsState, { step: "listed" }>;

const loadFallback = "No se pudo cargar la información para compartir.";

/** GETs what a share dialog shows. `undefined` means the dialog closed first. */
async function loadShare<T>(
  path: string,
  signal?: AbortSignal,
): Promise<{ data: T } | { failure: Failure } | undefined> {
  try {
    const response = await fetch(path, { signal: signal ?? null });
    if (response.ok) return { data: (await response.json()) as T };
    const failure = await failureOf(response, loadFallback);
    return signal?.aborted ? undefined : { failure };
  } catch {
    return signal?.aborted ? undefined : { failure: { message: loadFallback, ineligible: false } };
  }
}

/**
 * Applies a state change that can unmount the focused control. If it did, focus moves to `next`; focus the person
 * moved elsewhere while the request was on its way stays put.
 */
function replaceFocused(update: () => void, next: () => HTMLElement | null | undefined) {
  const owner = document.activeElement;
  flushSync(update);
  if (owner && owner !== document.body && !owner.isConnected) next()?.focus();
}

/** Loads when the dialog opens; closing it aborts the request. */
function useLoad(load: (signal?: AbortSignal) => Promise<void>) {
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);
}

export function ShareDialog({ target, onClose }: { target: ShareTarget; onClose: () => void }) {
  return target.id ? (
    <ShareLink kind={target.kind} id={target.id} onClose={onClose} />
  ) : (
    <ShareGrants kind={target.kind} onClose={onClose} />
  );
}

function ShareLink({ kind, id, onClose }: { kind: ShareTarget["kind"]; id: string; onClose: () => void }) {
  const [state, setState] = useState<LinkState>({ step: "loading" });
  const blueprint = kind === "blueprint";
  const endpoint = blueprint ? `/shell/api/apps/${id}/blueprint` : `/shell/api/chats/${id}/share`;
  const load = useCallback(
    async (signal?: AbortSignal) => {
      setState({ step: "loading" });
      const result = await loadShare<Preview>(endpoint, signal);
      if (!result) return;
      setState(
        "data" in result
          ? { step: "recipient", preview: result.data, sending: false }
          : { step: "unavailable", failure: result.failure },
      );
    },
    [endpoint],
  );
  useLoad(load);

  async function issue(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (state.step !== "recipient" || state.sending) return;
    const { preview } = state;
    setState({ step: "recipient", preview, sending: true });
    const email = String(new FormData(event.currentTarget).get("email") ?? "").trim();
    const fallback = "No se pudo crear el enlace.";
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, version: preview.version }),
      });
      if (!response.ok) {
        const failure = await failureOf(response, fallback);
        if (response.status !== 409) return setState({ step: "recipient", preview, sending: false, failure });
        // The preview, the recipient field and Crear enlace privado go away; Volver a comprobar is what is left.
        return replaceFocused(
          () => setState({ step: "unavailable", failure }),
          () => document.getElementById(recheckId),
        );
      }
      const { id: grant } = (await response.json()) as { id: string };
      const sharedPath = blueprint ? "/shell/shared-blueprints" : "/shell/shared-chats";
      const link = new URL(`${sharedPath}/${grant}`, window.location.origin).href;
      // The recipient field goes away with its form; a person who sent from it lands on the link.
      replaceFocused(
        () => setState({ step: "issued", preview, link, copied: false }),
        () => document.getElementById("share-link"),
      );
    } catch {
      setState({ step: "recipient", preview, sending: false, failure: { message: fallback, ineligible: false } });
    }
  }

  function copy() {
    if (state.step !== "issued") return;
    void navigator.clipboard
      .writeText(state.link)
      .then(() => setState((current) => (current.step === "issued" ? { ...current, copied: true } : current)))
      .catch(() => document.getElementById("share-link")?.focus());
  }

  return (
    <ShareLinkView
      kind={kind}
      state={state}
      onRecheck={() => void load()}
      onIssue={(event) => void issue(event)}
      onCopy={copy}
      onClose={onClose}
    />
  );
}

function ShareGrants({ kind, onClose }: { kind: ShareTarget["kind"]; onClose: () => void }) {
  const [state, setState] = useState<GrantsState>({ step: "loading" });
  const grantList = useRef<HTMLUListElement>(null);
  const blueprint = kind === "blueprint";
  const endpoint = blueprint ? "/shell/api/blueprint-grants" : "/shell/api/share-grants";
  const load = useCallback(
    async (signal?: AbortSignal) => {
      setState({ step: "loading" });
      const result = await loadShare<{ grants: Grant[] }>(endpoint, signal);
      if (!result) return;
      setState(
        "data" in result
          ? { step: "listed", grants: result.data.grants, revoking: false }
          : { step: "failed", failure: result.failure },
      );
    },
    [endpoint],
  );
  useLoad(load);

  const listed = (next: (state: Listed) => Listed) =>
    setState((current) => (current.step === "listed" ? next(current) : current));

  async function revoke(id: string) {
    listed(({ grants }) => ({ step: "listed", grants, revoking: true }));
    try {
      const response = await fetch(`/shell/api/${blueprint ? "shared-blueprints" : "shared-chats"}/${id}`, {
        method: "DELETE",
      });
      if (!response.ok) throw new Error();
      // Revocar acceso goes away with the grant; if it still had focus, its row takes it and says the access is revoked.
      replaceFocused(
        () =>
          listed(({ grants }) => ({
            step: "listed",
            revoking: false,
            grants: grants.map((grant) => (grant.id === id ? { ...grant, revokedAt: Date.now() } : grant)),
          })),
        () => grantList.current?.querySelector<HTMLElement>(`[data-grant="${id}"]`),
      );
    } catch {
      listed(({ grants }) => ({
        step: "listed",
        grants,
        revoking: false,
        failure: { message: "No se pudo revocar el acceso.", ineligible: false },
      }));
    }
  }

  return (
    <ShareGrantsView
      kind={kind}
      state={state}
      grantList={grantList}
      onRetry={() => void load()}
      onRevoke={(grant) => void revoke(grant)}
      onClose={onClose}
    />
  );
}

const shareForm = "share-form";
const recheckId = "share-recheck";

/** The frame both share dialogs use: Cancelar or Cerrar closes natively, then at most one ink button. */
function ShareFrame({
  title,
  closeLabel,
  outcome,
  onClose,
  children,
}: {
  title: string;
  closeLabel: "Cancelar" | "Cerrar";
  outcome?: ReactNode;
  onClose: () => void;
  children: ReactNode;
}) {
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
              {closeLabel}
            </Button>
          </form>
          {outcome}
        </>
      }
    >
      {children}
    </Dialog>
  );
}

function ShareLoading({ height }: { height: string }) {
  return (
    <>
      <p className="ag-hint" role="status">
        Cargando…
      </p>
      <Skeleton height={height} radius="var(--radius-lg)" />
    </>
  );
}

function FailureAlert({ failure, action }: { failure: Failure; action?: ReactNode }) {
  return (
    <Alert role="alert" tone={failure.ineligible ? "warning" : "destructive"} title={failure.message} action={action} />
  );
}

export type ShareLinkViewProps = {
  kind: ShareTarget["kind"];
  state: LinkState;
  onRecheck: () => void;
  onIssue: (event: FormEvent<HTMLFormElement>) => void;
  onCopy: () => void;
  onClose: () => void;
};

/**
 * Sharing one chat or app: what the copy includes, then the recipient, then one ink button that names the outcome.
 * Stateless, so every state renders under test.
 */
export function ShareLinkView({ kind, state, onRecheck, onIssue, onCopy, onClose }: ShareLinkViewProps) {
  const outcome =
    state.step === "issued" ? (
      <Button key="outcome" icon="copy" onClick={onCopy}>
        Copiar enlace
      </Button>
    ) : state.step === "recipient" ? (
      <Button key="outcome" type="submit" form={shareForm} aria-disabled={state.sending || undefined}>
        Crear enlace privado
      </Button>
    ) : undefined;
  return (
    <ShareFrame
      title={kind === "blueprint" ? "Compartir como Blueprint" : "Compartir chat"}
      closeLabel={state.step === "issued" ? "Cerrar" : "Cancelar"}
      outcome={outcome}
      onClose={onClose}
    >
      {state.step === "loading" && <ShareLoading height="9rem" />}
      {state.step === "unavailable" && (
        <FailureAlert
          failure={state.failure}
          action={
            <Button id={recheckId} variant="outline" size="sm" onClick={onRecheck}>
              Volver a comprobar
            </Button>
          }
        />
      )}
      {(state.step === "recipient" || state.step === "issued") && (
        <>
          <SharePreview preview={state.preview} />
          {state.step === "recipient" && (
            <>
              {state.failure && <FailureAlert failure={state.failure} />}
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
            </>
          )}
        </>
      )}
      {state.step === "issued" && (
        <div className="share-issued">
          <p className="ag-hint" role="status">
            {state.copied ? "Enlace copiado." : "Envía este enlace al destinatario que elegiste."}
          </p>
          <Field label="Enlace privado">
            <Input id="share-link" value={state.link} readOnly onFocus={(event) => event.currentTarget.select()} />
          </Field>
        </div>
      )}
    </ShareFrame>
  );
}

/** What the copy includes and the copy itself, read before the recipient is chosen. */
function SharePreview({ preview }: { preview: Preview }) {
  return (
    <>
      {"spec" in preview ? (
        <div className="share-terms">
          <p>
            El destinatario podrá instalar una copia vacía en su propio espacio de trabajo. No se compartirán tus tareas
            ni tu historial.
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
                Este chat leyó datos de estas fuentes. Solo podrá abrir la copia quien pueda leerlas directamente. Si
                pierde ese acceso, no podrá volver a abrir la copia.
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
    </>
  );
}

export type ShareGrantsViewProps = {
  kind: ShareTarget["kind"];
  state: GrantsState;
  grantList?: Ref<HTMLUListElement>;
  onRetry: () => void;
  onRevoke: (grant: string) => void;
  onClose: () => void;
};

/** The links already sent, newest first, with Revocar acceso on each live one. Stateless, like `ShareLinkView`. */
export function ShareGrantsView({ kind, state, grantList, onRetry, onRevoke, onClose }: ShareGrantsViewProps) {
  const blueprint = kind === "blueprint";
  return (
    <ShareFrame
      title={blueprint ? "Accesos a Blueprints" : "Accesos compartidos"}
      closeLabel="Cerrar"
      onClose={onClose}
    >
      {state.step === "loading" && <ShareLoading height="3.5rem" />}
      {state.step === "failed" && (
        <FailureAlert
          failure={state.failure}
          action={
            <Button variant="outline" size="sm" onClick={onRetry}>
              Reintentar
            </Button>
          }
        />
      )}
      {state.step === "listed" && (
        <>
          {state.failure && <FailureAlert failure={state.failure} />}
          {state.grants.length ? (
            <ul ref={grantList} className="share-grants">
              {state.grants.map((grant) => (
                <li key={grant.id} data-grant={grant.id} tabIndex={-1}>
                  <div className="share-grant">
                    <strong>{grant.title}</strong>
                    <span>{grant.recipientEmail}</span>
                    <span className="ag-hint">
                      Creado el{" "}
                      <time dateTime={new Date(grant.createdAt).toISOString()}>
                        {grantDate.format(grant.createdAt)}
                      </time>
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
                      aria-disabled={state.revoking || undefined}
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
          )}
        </>
      )}
    </ShareFrame>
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
  /** `transient` is a network error or a 5xx: the same request ID can be sent again, and installs at most once. */
  const [failure, setFailure] = useState<{ message: string; transient: boolean }>();
  const submit = useRef<HTMLButtonElement>(null);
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

  async function install() {
    if (busy) return;
    setBusy(true);
    setFailure(undefined);
    const fallback = "No se pudo instalar la app.";
    try {
      const response = await fetch(`${path}/install`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceId, requestId }),
      });
      if (response.status === 401) return setView("signed-out");
      if (response.status === 404) return setView("denied");
      if (!response.ok) {
        return setFailure({ message: await errorMessage(response, fallback), transient: response.status >= 500 });
      }
      const { appId } = (await response.json()) as { appId: string };
      window.location.assign(`/shell/apps/${appId}`);
    } catch {
      setFailure({ message: fallback, transient: true });
    } finally {
      setBusy(false);
    }
  }

  const loaded = typeof view === "object";
  return (
    <ShellFrame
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
          <form
            className="shared-install"
            onSubmit={(event) => {
              event.preventDefault();
              void install();
            }}
          >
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
            {failure && (
              <Alert
                tone="destructive"
                title={failure.message}
                action={
                  failure.transient && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        // Reintentar goes away while the install runs; focus waits on the install button.
                        submit.current?.focus();
                        void install();
                      }}
                    >
                      Reintentar
                    </Button>
                  )
                }
              />
            )}
            <Button ref={submit} type="submit" loading={busy} aria-disabled={busy || undefined}>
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
