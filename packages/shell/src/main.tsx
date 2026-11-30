import { defaultPreset, presets } from "virtual:ag-os-theme";
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport, type UIMessage } from "ai";
import { type FormEvent, type Ref, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { AgentList } from "./agents";
import { type AppDraft, AppDraftPanel, AppList, type AppSummary, RunningApp } from "./apps";
import { ShareDialog, SharedBlueprint, SharedChat, type ShareTarget } from "./chat-sharing";
import { rejectedPrompt } from "./draft.ts";
import { Message, MessageContent } from "./message";
import { isPlainClick } from "./plain-click.ts";
import { SourceCitations, type SourceLabel, type SourceParts, SourcePicker } from "./source-parts";
import { type SourceSelection, scopeSourceSelection, sourcesForRetry } from "./source-selection.ts";
import { restoreTheme, saveTheme, type ThemeMode, type ThemeSelection, themeModes, themeStorageKey } from "./theme.ts";
import { UiSurfacePart } from "./ui-surface-part";
import "virtual:ag-os-theme.css";
import "./theme.css";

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

function chatIdFromPath(pathname: string): string | null {
  const match = pathname.match(/^\/shell\/chats\/([A-Za-z0-9-]+)$/);
  return match?.[1] ?? null;
}

function appRoute() {
  const path = window.location.pathname;
  return path === "/shell/apps" ? "list" : (path.match(/^\/shell\/apps\/([A-Za-z0-9-]+)$/)?.[1] ?? null);
}

const isAgentsRoute = () => window.location.pathname === "/shell/agents";
const viewPaths = { createApp: "/shell?createApp=1", agents: "/shell/agents" } as const;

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

const modeLabels: Record<ThemeMode, string> = { light: "Claro", dark: "Oscuro", system: "Sistema" };

function Settings({
  ref,
  theme,
  onChange,
}: {
  ref: Ref<HTMLDialogElement>;
  theme: ThemeSelection;
  onChange: (theme: ThemeSelection) => void;
}) {
  return (
    <dialog ref={ref} className="settings" aria-labelledby="settings-heading">
      <h2 id="settings-heading">Configuración</h2>
      <fieldset>
        <legend>Tema</legend>
        {presets.map(({ id, name, logo }) => (
          <label key={id} className="choice">
            <input
              type="radio"
              name="preset"
              checked={theme.preset === id}
              onChange={() => onChange({ ...theme, preset: id })}
            />
            <img src={logo} alt="" width="24" height="24" />
            {name}
          </label>
        ))}
      </fieldset>
      <fieldset>
        <legend>Apariencia</legend>
        {themeModes.map((mode) => (
          <label key={mode} className="choice">
            <input
              type="radio"
              name="mode"
              checked={theme.mode === mode}
              onChange={() => onChange({ ...theme, mode })}
            />
            {modeLabels[mode]}
          </label>
        ))}
      </fieldset>
      <form method="dialog">
        <button className="primary" type="submit">
          Listo
        </button>
      </form>
    </dialog>
  );
}

function Shell() {
  const settings = useRef<HTMLDialogElement>(null);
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
  const [activeApp, setActiveApp] = useState(appRoute);
  const [agentsView, setAgentsView] = useState(isAgentsRoute);
  const [appBrief, setAppBrief] = useState(() => window.location.search === "?createApp=1");
  const [appDraftEnabled, setAppDraftEnabled] = useState(false);
  const [activeChatId, setActiveChatId] = useState<string | null>(() => chatIdFromPath(window.location.pathname));
  const [threadKey, setThreadKey] = useState<string>(() => chatIdFromPath(window.location.pathname) ?? "new");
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

  useEffect(() => {
    if (session !== "signed-in") return;
    const controller = new AbortController();
    void fetch("/shell/api/apps", { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error();
        setApps((await response.json()).apps);
      })
      .catch(() => {
        if (!controller.signal.aborted) setAppsError(true);
      });
    return () => controller.abort();
  }, [session]);

  useEffect(() => {
    const onPopState = () => {
      navigation.current += 1;
      const id = chatIdFromPath(window.location.pathname);
      setActiveChatId(id);
      setHeadingFocusChatId(undefined);
      setThreadKey(id ?? `new-${Date.now()}`);
      setActiveApp(appRoute());
      setAgentsView(isAgentsRoute());
      setAppBrief(window.location.search === "?createApp=1");
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  function navigateTo(chatId: string | null, view?: keyof typeof viewPaths) {
    navigation.current += 1;
    const nextPath = chatId ? `/shell/chats/${chatId}` : view ? viewPaths[view] : "/shell";
    if (window.location.pathname + window.location.search !== nextPath) window.history.pushState(null, "", nextPath);
    setActiveChatId(chatId);
    setHeadingFocusChatId(undefined);
    setActiveApp(null);
    setAgentsView(view === "agents");
    setAppBrief(view === "createApp");
    setThreadKey(chatId ?? `new-${Date.now()}`);
    setRailOpen(false);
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
      navigateTo(chat.id);
      setHeadingFocusChatId(chat.id);
      return true;
    } catch {
      return false;
    }
  }

  async function signOut() {
    try {
      const response = await fetch("/auth/logout", { method: "POST" });
      if (response.ok || response.status === 401) window.location.replace("/shell");
      else setLogoutError(true);
    } catch {
      setLogoutError(true);
    }
  }

  return (
    <>
      <header className="header">
        <div className="header-left">
          {session === "signed-in" && (
            <button
              type="button"
              className="rail-toggle"
              aria-expanded={railOpen}
              aria-controls="chat-rail"
              onClick={() => setRailOpen((open) => !open)}
            >
              Chats
            </button>
          )}
          <span className="brand">
            <img src={brand.logo} alt="" width="32" height="32" />
            {brand.name}
          </span>
        </div>
        <div className="header-actions">
          <button
            type="button"
            onClick={() => {
              settings.current?.showModal();
              settings.current?.querySelector<HTMLInputElement>("input:checked")?.focus();
            }}
          >
            Configuración
          </button>
          {session === "signed-in" && (
            <button type="button" onClick={() => void signOut()}>
              Cerrar sesión
            </button>
          )}
        </div>
      </header>
      <Settings ref={settings} theme={theme} onChange={changeTheme} />
      {session === "signed-in" ? (
        <div className="workspace-shell">
          <aside id="chat-rail" className={`rail ${railOpen ? "is-open" : ""}`} aria-label="Navegación">
            <div className="rail-section">
              <p className="eyebrow">Workspace</p>
              {workspaces.length > 1 ? (
                <select
                  aria-label="Workspace"
                  value={workspaceId ?? ""}
                  onChange={(event) => {
                    const next = event.target.value || null;
                    navigation.current += 1;
                    setWorkspaceId(next);
                    void refreshChats(next);
                  }}
                >
                  {workspaces.map((ws) => (
                    <option key={ws.id} value={ws.id}>
                      {ws.name}
                    </option>
                  ))}
                </select>
              ) : (
                <p className="workspace-name">{workspaces[0]?.name ?? "Personal"}</p>
              )}
            </div>
            <button type="button" className="primary rail-new" onClick={() => navigateTo(null)}>
              Nuevo chat
            </button>
            <a
              className="rail-agents"
              href="/shell/agents"
              aria-current={agentsView ? "page" : undefined}
              onClick={(event) => {
                if (!isPlainClick(event)) return;
                event.preventDefault();
                navigateTo(null, "agents");
              }}
            >
              Agentes
            </a>
            <nav className="rail-chats" aria-label="Chats">
              <p className="eyebrow">Chats</p>
              {chats.length === 0 ? (
                <p className="muted rail-empty">Aún no tienes chats.</p>
              ) : (
                <ul>
                  {chats.map((chat) => (
                    <li key={chat.id}>
                      <a
                        href={`/shell/chats/${chat.id}`}
                        className={chat.id === activeChatId ? "is-active" : undefined}
                        aria-current={chat.id === activeChatId ? "page" : undefined}
                        onClick={(event) => {
                          event.preventDefault();
                          navigateTo(chat.id);
                        }}
                      >
                        {chat.title}
                      </a>
                    </li>
                  ))}
                </ul>
              )}
            </nav>
            <nav className="rail-apps" aria-label="Apps">
              <a className="eyebrow" href="/shell/apps">
                Apps
              </a>
              {appDraftEnabled && (
                <button type="button" onClick={() => navigateTo(null, "createApp")}>
                  Crear app
                </button>
              )}
              {apps?.length ? (
                <ul>
                  {apps.map((app) => (
                    <li key={app.id}>
                      <a href={`/shell/apps/${app.id}`} aria-current={activeApp === app.id ? "page" : undefined}>
                        {app.name}
                      </a>
                    </li>
                  ))}
                </ul>
              ) : null}
            </nav>
            <button type="button" onClick={() => setShareDialog({ kind: "chat" })}>
              Accesos compartidos
            </button>
            <button type="button" onClick={() => setShareDialog({ kind: "blueprint" })}>
              Accesos a Blueprints
            </button>
          </aside>
          <main>
            {logoutError && <p role="alert">No se pudo cerrar la sesión.</p>}
            {!activeApp && activeChatId && (
              <div className="share-actions">
                <button type="button" onClick={() => setShareDialog({ kind: "chat", id: activeChatId })}>
                  Compartir
                </button>
              </div>
            )}
            {agentsView ? (
              <AgentList key={workspaceId ?? ""} workspaceId={workspaceId} onStart={startAgentChat} />
            ) : activeApp === "list" ? (
              apps ? (
                <AppList apps={apps} onCreate={appDraftEnabled ? () => navigateTo(null, "createApp") : undefined} />
              ) : appsError ? (
                <p role="alert">No se pudieron cargar las apps.</p>
              ) : (
                <p role="status">Cargando apps…</p>
              )
            ) : activeApp ? (
              <RunningApp
                key={activeApp}
                id={activeApp}
                onShare={() => setShareDialog({ kind: "blueprint", id: activeApp })}
              />
            ) : (
              <ChatThread
                key={threadKey}
                chatId={activeChatId}
                workspaceId={workspaceId}
                appBrief={appDraftEnabled && appBrief}
                focusHeading={headingFocusChatId === activeChatId}
                onChatCreated={(chat) => {
                  window.history.pushState(null, "", `/shell/chats/${chat.id}`);
                  setActiveChatId(chat.id);
                  setChats((prev) => [chat, ...prev.filter((item) => item.id !== chat.id)]);
                }}
                onRefreshChats={() => void refreshChats(workspaces.length > 1 ? workspaceId : null)}
                onBackToChats={() => navigateTo(null)}
              />
            )}
          </main>
          {shareDialog && <ShareDialog target={shareDialog} onClose={() => setShareDialog(undefined)} />}
        </div>
      ) : (
        <main>
          {logoutError && <p role="alert">No se pudo cerrar la sesión.</p>}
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
        </main>
      )}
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
