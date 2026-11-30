import { defaultPreset, presets } from "virtual:ag-os-theme";
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport, type UIMessage } from "ai";
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { AgentList } from "./agents";
import { type AppDraft, AppDraftPanel, AppList, type AppSummary, RunningApp } from "./apps";
import { ShareDialog, SharedBlueprint, SharedChat, type ShareTarget } from "./chat-sharing";
import { type Destination, destinationPath, destinationTitle, parseDestination, railCurrent } from "./destination.ts";
import { rejectedPrompt } from "./draft.ts";
import { Message, MessageContent } from "./message";
import { SourceCitations, type SourceLabel, type SourceParts, SourcePicker } from "./source-parts";
import { type SourceSelection, scopeSourceSelection, sourcesForRetry } from "./source-selection.ts";
import { restoreTheme, saveTheme, type ThemeSelection, themeStorageKey } from "./theme.ts";
import { Button, Dialog, Rail, type RailItem, Select, ShellFrame, ThemeSettings } from "./ui";
import { UiSurfacePart } from "./ui-surface-part";
import "virtual:ag-os-theme.css";
import "./legacy.css";

const loginPath = "/auth/shell/login";
const suggestions = ["Ayúdame a organizar mis ideas", "Explícame algo nuevo", "Dame ideas para empezar"];

type Workspace = { id: string; name: string };
type TurnState = "streaming" | "completed" | "cancelled" | "failed" | "interrupted";
type ChatSummary = {
  id: string;
  workspaceId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
};
type ChatTurn = {
  id: string;
  chatId: string;
  sequence: number;
  requestId: string;
  state: TurnState;
  userMessage: string;
  assistantMessage: string | null;
  sourceIds: string[];
  references?: SourceLabel[];
};

type ChatAgent = {
  name: string;
  starters: string[];
  sources: string[];
  unavailableSources: number;
  enabled: boolean;
};

type ShellMessage = UIMessage<unknown, { sources: SourceParts }>;

const turnStateLabel: Record<Exclude<TurnState, "completed">, string> = {
  streaming: "En curso",
  cancelled: "Detenida",
  failed: "Error",
  interrupted: "Interrumpida",
};

const agentsPath = destinationPath({ kind: "agents" });
const createAppPath = destinationPath({ kind: "new-chat", appBrief: true });

/** What the panel shows. The thread key outlives a draft's promotion to a saved chat, so the thread stays mounted. */
type View = { destination: Destination; thread: string };

function viewAt(generation: number): View {
  const destination = parseDestination(window.location.pathname, window.location.search);
  return { destination, thread: destination.kind === "chat" ? destination.chatId : `new-${generation}` };
}

function turnsToMessages(turns: ChatTurn[]): { messages: ShellMessage[]; states: Record<string, TurnState> } {
  const messages: ShellMessage[] = [];
  const states: Record<string, TurnState> = {};
  for (const turn of turns) {
    messages.push({
      id: `${turn.id}-user`,
      role: "user",
      parts: [{ type: "text", text: turn.userMessage }],
    });
    const assistantId = `${turn.id}-assistant`;
    if (turn.assistantMessage !== null || turn.state !== "completed" || turn.references?.length) {
      messages.push({
        id: assistantId,
        role: "assistant",
        parts: [
          { type: "text", text: turn.assistantMessage ?? "" },
          ...(turn.references?.length
            ? [{ type: "data-sources" as const, data: { references: turn.references, failures: [] } }]
            : []),
        ],
      });
      if (turn.state !== "completed") states[assistantId] = turn.state;
    }
  }
  return { messages, states };
}

type ThreadProps = {
  chatId: string | null;
  workspaceId: string | null;
  appBrief: boolean;
  focusHeading: boolean;
  onChatCreated: (chat: ChatSummary) => void;
  onRefreshChats: () => void;
  onBackToChats: () => void;
};

function ChatThread({
  chatId,
  workspaceId,
  appBrief,
  focusHeading,
  onChatCreated,
  onRefreshChats,
  onBackToChats,
}: ThreadProps) {
  const conversation = useRef<HTMLDivElement>(null);
  const headingFocusPending = useRef(focusHeading);
  const composer = useRef<HTMLFormElement>(null);
  const [draft, setDraft] = useState("");
  const [notice, setNotice] = useState("");
  const [loadState, setLoadState] = useState<"ready" | "loading" | "denied" | "error">(chatId ? "loading" : "ready");
  const [turnStates, setTurnStates] = useState<Record<string, TurnState>>({});
  const [lastTurns, setLastTurns] = useState<ChatTurn[]>([]);
  const [appDrafts, setAppDrafts] = useState<AppDraft[]>([]);
  const [externallySourced, setExternallySourced] = useState(false);
  const [agent, setAgent] = useState<ChatAgent | null>(null);
  const [draftOpen, setDraftOpen] = useState(false);
  const appDraft = appDrafts.findLast(({ state }) => state === "previewed");
  const sourceWorkspaceId = chatId ? null : workspaceId;
  const [sourceSelection, setSourceSelection] = useState<SourceSelection>({
    workspaceId: sourceWorkspaceId,
    ids: undefined,
  });
  const scopedSelection = scopeSourceSelection(sourceSelection, sourceWorkspaceId);
  if (scopedSelection !== sourceSelection) setSourceSelection(scopedSelection);
  const setSelectedSources = (ids: string[] | undefined) => setSourceSelection({ workspaceId: sourceWorkspaceId, ids });

  const activeChatIdRef = useRef<string | null>(chatId);
  const createdChatIdRef = useRef<string | null>(null);
  const pendingRequestIdRef = useRef<string>("");
  const pendingPromptRef = useRef("");
  activeChatIdRef.current = chatId;

  const transport = useMemo(
    () =>
      new DefaultChatTransport<ShellMessage>({
        api: "/shell/api/chats",
        prepareSendMessagesRequest({ messages, body }) {
          const targetId = activeChatIdRef.current;
          const user = messages.findLast((message) => message.role === "user");
          const prompt = user?.parts.map((part) => (part.type === "text" ? part.text : "")).join("") ?? "";
          const requestId = pendingRequestIdRef.current || crypto.randomUUID();
          return {
            api: `/shell/api/chats/${targetId}/messages`,
            body: { prompt, requestId, sourceIds: body?.sourceIds },
          };
        },
      }),
    [],
  );

  const loadThread = useCallback(async (id: string) => {
    try {
      const response = await fetch(`/shell/api/chats/${id}`);
      if (response.status === 404) {
        setLoadState("denied");
        return null;
      }
      if (!response.ok) {
        setLoadState("error");
        return null;
      }
      const data = (await response.json()) as {
        chat: { externallySourced: boolean };
        turns: ChatTurn[];
        drafts: AppDraft[];
        agent: ChatAgent | null;
      };
      setAgent(data.agent);
      if (data.agent?.enabled === false) setNotice("Este agente fue desactivado.");
      else if (data.agent?.sources.length && data.turns.length === 0) {
        setSourceSelection({ workspaceId: null, ids: data.agent.sources });
      }
      setLastTurns(data.turns);
      setAppDrafts(data.drafts);
      setExternallySourced(data.chat.externallySourced);
      const converted = turnsToMessages(data.turns);
      setTurnStates(converted.states);
      setLoadState("ready");
      return converted.messages;
    } catch {
      setLoadState("error");
      return null;
    }
  }, []);

  const { error, messages, setMessages, status, sendMessage, stop } = useChat<ShellMessage>({
    transport,
    onFinish({ isAbort, isDisconnect, isError }) {
      const incomplete = isAbort || isDisconnect || isError;
      if (isAbort) setNotice("Respuesta detenida.");
      else if (isDisconnect || isError) setNotice("No se pudo generar la respuesta.");
      else setNotice("Respuesta completada.");
      const id = activeChatIdRef.current;
      if (id) {
        void loadThread(id).then((loaded) => {
          if (loaded && incomplete) setMessages(loaded);
        });
      }
      onRefreshChats();
    },
    onError(error) {
      const unsent = rejectedPrompt(error, pendingPromptRef.current);
      if (unsent !== undefined) setDraft((current) => current || unsent);
      setNotice("No se pudo generar la respuesta.");
      const id = activeChatIdRef.current;
      if (id) {
        void loadThread(id).then((loaded) => {
          if (loaded) setMessages(loaded);
        });
      }
      onRefreshChats();
    },
  });
  useEffect(() => {
    if (!chatId) {
      createdChatIdRef.current = null;
      setLoadState("ready");
      setMessages([]);
      setTurnStates({});
      setLastTurns([]);
      setAppDrafts([]);
      setExternallySourced(false);
      setDraftOpen(false);
      setNotice("");
      return;
    }
    if (chatId === createdChatIdRef.current) return;
    let cancelled = false;
    setLoadState("loading");
    void loadThread(chatId).then((loaded) => {
      if (cancelled || !loaded) return;
      setMessages(loaded);
    });
    return () => {
      cancelled = true;
    };
  }, [chatId, loadThread, setMessages]);

  useEffect(() => {
    if (loadState !== "ready") return;
    const transcript = conversation.current;
    const form = composer.current;
    const page = document.scrollingElement;
    if (!transcript || !form || !page) return;

    const nearBottom = () => page.scrollHeight - page.clientHeight - page.scrollTop <= 24;
    let following = true;
    const updateFollowing = () => {
      following = nearBottom();
    };
    const observer = new ResizeObserver(() => {
      if (following && transcript.getClientRects().length) page.scrollTop = page.scrollHeight;
    });

    window.addEventListener("scroll", updateFollowing, { passive: true });
    observer.observe(transcript);
    observer.observe(form);
    return () => {
      observer.disconnect();
      window.removeEventListener("scroll", updateFollowing);
    };
  }, [loadState]);

  useEffect(() => {
    if (loadState === "loading" || !headingFocusPending.current) return;
    headingFocusPending.current = false;
    const heading = { ready: "chat-heading", denied: "denied-heading", error: "error-heading" }[loadState];
    document.getElementById(heading)?.focus({ preventScroll: true });
  }, [loadState]);

  useEffect(() => {
    if (!draftOpen) return;
    document.getElementById("app-draft-heading")?.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }, [draftOpen]);

  const busy = status === "submitted" || status === "streaming";
  const agentOff = agent?.enabled === false;
  const lastTurn = lastTurns.at(-1);
  const lastFailedOrStopped =
    lastTurn !== undefined &&
    (lastTurn.state === "cancelled" || lastTurn.state === "failed" || lastTurn.state === "interrupted");
  const canRetry =
    !busy &&
    rejectedPrompt(error, pendingPromptRef.current) === undefined &&
    (status === "error" || notice === "Respuesta detenida." || lastFailedOrStopped);

  async function submitPrompt(text: string, sourceIds = scopedSelection.ids ?? []) {
    const prompt = text.trim();
    if (busy || !prompt || agentOff) return;
    let targetId = activeChatIdRef.current;
    if (!targetId) {
      try {
        const response = await fetch("/shell/api/chats", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(workspaceId ? { workspaceId } : {}),
        });
        if (!response.ok) {
          setNotice("No se pudo crear el chat.");
          return;
        }
        const created = (await response.json()) as { chat: ChatSummary };
        targetId = created.chat.id;
        activeChatIdRef.current = targetId;
        createdChatIdRef.current = targetId;
        onChatCreated(created.chat);
      } catch {
        setNotice("No se pudo crear el chat.");
        return;
      }
    }
    pendingRequestIdRef.current = crypto.randomUUID();
    pendingPromptRef.current = prompt;
    setNotice("Generando respuesta…");
    setSelectedSources(undefined);
    void sendMessage({ text: prompt }, { body: { sourceIds } });
  }

  function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const prompt = draft.trim();
    if (busy || !prompt || agentOff) return;
    setDraft("");
    void submitPrompt(prompt);
  }

  function retry() {
    const prompt =
      lastTurn?.userMessage ??
      messages
        .findLast((message) => message.role === "user")
        ?.parts.map((part) => (part.type === "text" ? part.text : ""))
        .join("") ??
      "";
    if (!prompt.trim()) return;
    void submitPrompt(prompt, sourcesForRetry(scopedSelection.ids, lastTurn?.sourceIds));
  }

  if (loadState === "loading") {
    return (
      <section className="empty" aria-live="polite">
        <p role="status">Cargando conversación…</p>
      </section>
    );
  }

  if (loadState === "denied") {
    return (
      <section className="empty" role="alert" aria-labelledby="denied-heading">
        <p className="eyebrow">Acceso denegado</p>
        <h1 id="denied-heading" tabIndex={-1}>
          Chat no disponible
        </h1>
        <p className="muted">No tienes permiso para ver este chat o ya no existe.</p>
        <button type="button" className="primary" onClick={onBackToChats}>
          Volver a tus chats
        </button>
      </section>
    );
  }

  if (loadState === "error") {
    return (
      <section className="empty" role="alert">
        <p className="eyebrow">Error</p>
        <h1 id="error-heading" tabIndex={-1}>
          No se pudo cargar el chat
        </h1>
        <button type="button" className="primary" onClick={onBackToChats}>
          Volver a tus chats
        </button>
      </section>
    );
  }

  return (
    <div className={appDraft ? `chat-layout has-draft ${draftOpen ? "draft-open" : ""}` : "chat-layout"}>
      <div className="chat-thread">
        <div className="conversation" ref={conversation}>
          {messages.length === 0 ? (
            <section className="empty" aria-labelledby="chat-heading">
              <p className="eyebrow">{agent?.name ?? "Nuevo chat"}</p>
              <h1 id="chat-heading" tabIndex={-1}>
                {appBrief ? "¿Qué app quieres crear?" : "¿En qué puedo ayudarte?"}
              </h1>
              <p className="muted">
                {appBrief
                  ? "Describe la lista de tareas que necesitas."
                  : "Escribe una pregunta o empieza con una idea."}
              </p>
              <div className="suggestions">
                {(appBrief ? ["Crea una app de lista para la mudanza"] : (agent?.starters ?? suggestions)).map(
                  (prompt) => (
                    <button key={prompt} type="button" onClick={() => setDraft(prompt)}>
                      {prompt}
                    </button>
                  ),
                )}
              </div>
            </section>
          ) : (
            <section className="transcript" aria-label="Conversación">
              {messages.map((message) => {
                const state = turnStates[message.id];
                const text = message.parts.map((part) => (part.type === "text" ? part.text : "")).join("");
                return (
                  <Message key={message.id} from={message.role}>
                    <div className="message-header">
                      <p className="eyebrow">{message.role === "user" ? "Tú" : (agent?.name ?? "Asistente")}</p>
                      {state && state !== "completed" && (
                        <span className={`turn-badge is-${state}`}>{turnStateLabel[state]}</span>
                      )}
                    </div>
                    <MessageContent>
                      {text || (state && state !== "completed" ? "Sin respuesta completa." : "")}
                    </MessageContent>
                    {message.role === "assistant" &&
                      message.parts.map((part) => {
                        if (part.type === "tool-displayUi") return <UiSurfacePart key={part.toolCallId} part={part} />;
                        if (part.type === "data-sources") {
                          return (
                            <SourceCitations
                              key="sources"
                              {...part.data}
                              chatId={chatId}
                              onDraft={(draft) => {
                                setAppDrafts((current) => [...current, draft]);
                                setDraftOpen(true);
                              }}
                            />
                          );
                        }
                        return null;
                      })}
                  </Message>
                );
              })}
            </section>
          )}
        </div>
        {appDraft && (
          <button type="button" className="draft-open-button" onClick={() => setDraftOpen(true)}>
            Ver app en borrador
          </button>
        )}
        <form className="composer" ref={composer} onSubmit={send}>
          <label htmlFor="prompt">Tu mensaje</label>
          <textarea
            id="prompt"
            value={draft}
            maxLength={2000}
            placeholder={appBrief && messages.length === 0 ? "Describe tu app…" : "Escribe un mensaje…"}
            rows={2}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
          />
          <div className="composer-actions">
            <output>{notice}</output>
            <SourcePicker
              chatId={chatId}
              workspaceId={workspaceId}
              selected={scopedSelection.ids ?? []}
              unavailable={agent?.unavailableSources ?? 0}
              onSelect={setSelectedSources}
              disabled={busy}
            />
            {canRetry && (
              <button type="button" onClick={retry}>
                Reintentar
              </button>
            )}
            <button
              className="primary"
              type={busy ? "button" : "submit"}
              aria-disabled={!busy && (!draft.trim() || agentOff)}
              onClick={() => {
                if (busy) void stop();
              }}
            >
              {busy ? "Detener" : "Enviar"}
            </button>
          </div>
        </form>
      </div>
      {appDraft && (
        <AppDraftPanel
          key={appDraft.id}
          draft={appDraft}
          externallySourced={externallySourced}
          onBack={() => setDraftOpen(false)}
          onCancel={() => {
            setAppDrafts((current) => current.filter(({ id }) => id !== appDraft.id));
            setDraftOpen(false);
            setNotice("Borrador cancelado.");
          }}
        />
      )}
    </div>
  );
}

function Shell() {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [theme, setTheme] = useState(() =>
    restoreTheme(
      () => localStorage.getItem(themeStorageKey),
      document.documentElement,
      presets.map(({ id }) => id),
      defaultPreset,
    ),
  );
  const brand = presets.find(({ id }) => id === theme.preset) ?? presets[0];
  useEffect(() => {
    document.title = `Chat · ${brand.name}`;
  }, [brand.name]);
  function changeTheme(next: ThemeSelection) {
    setTheme(next);
    saveTheme(next, (value) => localStorage.setItem(themeStorageKey, value), document.documentElement);
  }
  const [session, setSession] = useState<"loading" | "signed-in" | "signed-out" | "error">("loading");
  const [logoutError, setLogoutError] = useState(false);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [apps, setApps] = useState<AppSummary[]>();
  const [appsError, setAppsError] = useState(false);
  const [appDraftEnabled, setAppDraftEnabled] = useState(false);
  const [view, setView] = useState(() => viewAt(0));
  // The latest view, for a chat whose creation returns after the person moved on.
  const viewRef = useRef(view);
  const { destination } = view;
  const [railOpen, setRailOpen] = useState(false);
  const [shareDialog, setShareDialog] = useState<ShareTarget>();
  const [headingFocusChatId, setHeadingFocusChatId] = useState<string>();
  const navigation = useRef(0);

  useEffect(() => {
    fetch("/shell/session")
      .then((response) => setSession(response.ok ? "signed-in" : response.status === 401 ? "signed-out" : "error"))
      .catch(() => setSession("error"));
  }, []);

  const refreshChats = useCallback(async (selectedWorkspaceId?: string | null) => {
    const query = selectedWorkspaceId ? `?workspaceId=${encodeURIComponent(selectedWorkspaceId)}` : "";
    const response = await fetch(`/shell/api/chats${query}`);
    if (!response.ok) return;
    const data = (await response.json()) as { chats: ChatSummary[] };
    setChats(data.chats);
  }, []);

  useEffect(() => {
    if (session !== "signed-in") return;
    let cancelled = false;
    void fetch("/shell/api/workspaces")
      .then((response) => (response.ok ? response.json() : null))
      .then((data: { workspaces: Workspace[]; appDraftEnabled: boolean } | null) => {
        if (cancelled) return;
        const list = data?.workspaces ?? [];
        setWorkspaces(list);
        setAppDraftEnabled(data?.appDraftEnabled === true);
        const first = list[0]?.id ?? null;
        setWorkspaceId((current) => current ?? first);
        void refreshChats(list.length > 1 ? first : null);
      })
      .catch(() => {
        if (!cancelled) void refreshChats();
      });
    return () => {
      cancelled = true;
    };
  }, [session, refreshChats]);

  // Loads on sign-in and again each time the person opens the app list, so a failed load does not last the session.
  const appsRequest = useRef<AbortController>(null);
  const loadApps = useCallback(() => {
    appsRequest.current?.abort();
    const controller = new AbortController();
    appsRequest.current = controller;
    setAppsError(false);
    void fetch("/shell/api/apps", { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error();
        setApps((await response.json()).apps);
      })
      .catch(() => {
        if (!controller.signal.aborted) setAppsError(true);
      });
  }, []);

  useEffect(() => {
    if (session !== "signed-in") return;
    loadApps();
    return () => appsRequest.current?.abort();
  }, [session, loadApps]);

  const showLocation = useCallback(() => {
    navigation.current += 1;
    viewRef.current = viewAt(navigation.current);
    setView(viewRef.current);
    setHeadingFocusChatId(undefined);
    setRailOpen(false);
    if (viewRef.current.destination.kind === "apps") loadApps();
  }, [loadApps]);

  useEffect(() => {
    window.addEventListener("popstate", showLocation);
    return () => window.removeEventListener("popstate", showLocation);
  }, [showLocation]);

  function go(path: string) {
    if (window.location.pathname + window.location.search !== path) window.history.pushState(null, "", path);
    showLocation();
  }

  /**
   * A new chat's first message created it: its URL replaces the draft's, and the same thread stays mounted. Only while
   * that draft is still the view. Every navigation gives a new thread key, so a person who moved on keeps their place,
   * and the chat answers in the background and joins the rail.
   */
  function promoteDraft(thread: string, chat: ChatSummary) {
    if (viewRef.current.thread !== thread) return;
    const promoted: Destination = { kind: "chat", chatId: chat.id };
    window.history.pushState(null, "", destinationPath(promoted));
    viewRef.current = { destination: promoted, thread };
    setView(viewRef.current);
    setChats((prev) => [chat, ...prev.filter((item) => item.id !== chat.id)]);
  }

  async function startAgentChat(agentProfileId: string) {
    const started = navigation.current;
    try {
      const response = await fetch("/shell/api/chats", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(workspaceId ? { workspaceId, agentProfileId } : { agentProfileId }),
      });
      if (!response.ok) return false;
      const { chat } = (await response.json()) as { chat: ChatSummary };
      // The person moved on while the chat was created, so it waits in its workspace's list.
      if (navigation.current !== started) return true;
      setChats((prev) => [chat, ...prev]);
      go(`/shell/chats/${chat.id}`);
      setHeadingFocusChatId(chat.id);
      return true;
    } catch {
      return false;
    }
  }

  // The alert renders in the panel, which is inert under the open narrow rail.
  function failSignOut() {
    setLogoutError(true);
    setRailOpen(false);
  }

  async function signOut() {
    try {
      const response = await fetch("/auth/logout", { method: "POST" });
      if (response.ok || response.status === 401) window.location.replace("/shell");
      else failSignOut();
    } catch {
      failSignOut();
    }
  }

  const workspaceName = workspaces.find(({ id }) => id === workspaceId)?.name ?? workspaces[0]?.name ?? "Personal";
  const railChats: RailItem[] = chats.map(({ id, title }) => ({ id, title, href: `/shell/chats/${id}` }));
  const railApps: RailItem[] | undefined = apps?.map(({ id, name }) => ({
    id,
    title: name,
    href: `/shell/apps/${id}`,
  }));
  const current = railCurrent(destination);
  const settings = (
    <Dialog open={settingsOpen} onOpenChange={setSettingsOpen} title="Configuración" size="sm">
      <ThemeSettings presets={presets} preset={theme.preset} mode={theme.mode} onChange={changeTheme} />
    </Dialog>
  );
  const logoutAlert = logoutError && <p role="alert">No se pudo cerrar la sesión.</p>;

  if (session !== "signed-in") {
    return (
      <>
        <ShellFrame
          title={
            <>
              <img className="ag-shell-logo" src={brand.logo} alt="" />
              {brand.name}
            </>
          }
          actions={
            <Button variant="ghost" size="sm" onClick={() => setSettingsOpen(true)}>
              Configuración
            </Button>
          }
        >
          {logoutAlert}
          <section className="empty" aria-labelledby="welcome-heading">
            <p className="eyebrow">Chat</p>
            <h1 id="welcome-heading">Te damos la bienvenida</h1>
            {session === "loading" && <p role="status">Comprobando la sesión…</p>}
            {session === "error" && <p role="alert">No se pudo comprobar la sesión.</p>}
            {session !== "loading" && (
              <>
                <p className="muted">Inicia sesión para conversar con el asistente.</p>
                <a className="primary" href={loginPath}>
                  Iniciar sesión
                </a>
              </>
            )}
          </section>
        </ShellFrame>
        {settings}
      </>
    );
  }

  return (
    <>
      <ShellFrame
        railOpen={railOpen}
        onRailOpenChange={setRailOpen}
        title={destinationTitle(destination, railChats, railApps)}
        actions={
          destination.kind === "chat" && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => setShareDialog({ kind: "chat", id: destination.chatId })}
            >
              Compartir
            </Button>
          )
        }
        rail={
          <Rail
            workspace={workspaceName}
            workspacePicker={
              workspaces.length > 1 ? (
                <Select
                  variant="ghost"
                  aria-label="Workspace"
                  value={workspaceId ?? undefined}
                  options={workspaces.map(({ id, name }) => ({ value: id, label: name }))}
                  onValueChange={(next) => {
                    navigation.current += 1;
                    setWorkspaceId(next);
                    void refreshChats(next);
                  }}
                />
              ) : undefined
            }
            logo={brand.logo}
            views={[{ id: "agents", title: "Agentes", href: agentsPath }]}
            chats={railChats}
            apps={railApps}
            current={current.row}
            onNew={() => go("/shell")}
            onSelect={(item) => go(item.href ?? "/shell")}
            appsHref="/shell/apps"
            appsCurrent={current.appList}
            onCreateApp={appDraftEnabled ? () => go(createAppPath) : undefined}
            footer={
              <>
                <Button variant="ghost" size="sm" onClick={() => setSettingsOpen(true)}>
                  Configuración
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setShareDialog({ kind: "chat" })}>
                  Accesos compartidos
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setShareDialog({ kind: "blueprint" })}>
                  Accesos a Blueprints
                </Button>
                <Button variant="ghost" size="sm" onClick={() => void signOut()}>
                  Cerrar sesión
                </Button>
              </>
            }
          />
        }
      >
        {logoutAlert}
        {destination.kind === "agents" ? (
          <AgentList key={workspaceId ?? ""} workspaceId={workspaceId} onStart={startAgentChat} />
        ) : destination.kind === "apps" ? (
          <AppList
            apps={apps}
            failed={appsError}
            onRetry={loadApps}
            onCreate={appDraftEnabled ? () => go(createAppPath) : undefined}
          />
        ) : destination.kind === "app" ? (
          <RunningApp
            key={destination.appId}
            id={destination.appId}
            onShare={() => setShareDialog({ kind: "blueprint", id: destination.appId })}
          />
        ) : (
          <ChatThread
            key={view.thread}
            chatId={destination.kind === "chat" ? destination.chatId : null}
            workspaceId={workspaceId}
            appBrief={appDraftEnabled && destination.kind === "new-chat" && destination.appBrief}
            focusHeading={destination.kind === "chat" && headingFocusChatId === destination.chatId}
            onChatCreated={(chat) => promoteDraft(view.thread, chat)}
            onRefreshChats={() => void refreshChats(workspaces.length > 1 ? workspaceId : null)}
            onBackToChats={() => go("/shell")}
          />
        )}
      </ShellFrame>
      {settings}
      {shareDialog && <ShareDialog target={shareDialog} onClose={() => setShareDialog(undefined)} />}
    </>
  );
}

const root = document.getElementById("root");
const [, shareKind, sharedId] =
  window.location.pathname.match(/^\/shell\/shared-(chats|blueprints)\/([0-9a-f-]{36})$/u) ?? [];
if (root) {
  if (sharedId) {
    restoreTheme(
      () => localStorage.getItem(themeStorageKey),
      document.documentElement,
      presets.map(({ id }) => id),
      defaultPreset,
    );
  }
  createRoot(root).render(
    sharedId ? (
      shareKind === "blueprints" ? (
        <SharedBlueprint id={sharedId} loginPath={loginPath} />
      ) : (
        <SharedChat id={sharedId} loginPath={loginPath} />
      )
    ) : (
      <Shell />
    ),
  );
}
