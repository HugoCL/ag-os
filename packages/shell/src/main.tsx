import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport, type UIMessage } from "ai";
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Message, MessageContent } from "./message";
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
};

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

function turnsToMessages(turns: ChatTurn[]): { messages: UIMessage[]; states: Record<string, TurnState> } {
  const messages: UIMessage[] = [];
  const states: Record<string, TurnState> = {};
  for (const turn of turns) {
    messages.push({
      id: `${turn.id}-user`,
      role: "user",
      parts: [{ type: "text", text: turn.userMessage }],
    });
    const assistantId = `${turn.id}-assistant`;
    if (turn.assistantMessage !== null || turn.state !== "completed") {
      messages.push({
        id: assistantId,
        role: "assistant",
        parts: [{ type: "text", text: turn.assistantMessage ?? "" }],
      });
      if (turn.state !== "completed") states[assistantId] = turn.state;
    }
  }
  return { messages, states };
}

type ThreadProps = {
  chatId: string | null;
  workspaceId: string | null;
  onChatCreated: (chat: ChatSummary) => void;
  onRefreshChats: () => void;
  onBackToChats: () => void;
};

function ChatThread({ chatId, workspaceId, onChatCreated, onRefreshChats, onBackToChats }: ThreadProps) {
  const [draft, setDraft] = useState("");
  const [notice, setNotice] = useState("");
  const [loadState, setLoadState] = useState<"ready" | "loading" | "denied" | "error">(chatId ? "loading" : "ready");
  const [turnStates, setTurnStates] = useState<Record<string, TurnState>>({});
  const [lastTurns, setLastTurns] = useState<ChatTurn[]>([]);

  const activeChatIdRef = useRef<string | null>(chatId);
  const createdChatIdRef = useRef<string | null>(null);
  const pendingRequestIdRef = useRef<string>("");
  activeChatIdRef.current = chatId;

  const transport = useMemo(
    () =>
      new DefaultChatTransport({
        api: "/shell/api/chats",
        prepareSendMessagesRequest({ messages }) {
          const targetId = activeChatIdRef.current;
          const user = messages.findLast((message) => message.role === "user");
          const prompt = user?.parts.map((part) => (part.type === "text" ? part.text : "")).join("") ?? "";
          const requestId = pendingRequestIdRef.current || crypto.randomUUID();
          return {
            api: `/shell/api/chats/${targetId}/messages`,
            body: { prompt, requestId },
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
      const data = (await response.json()) as { chat: ChatSummary; turns: ChatTurn[] };
      setLastTurns(data.turns);
      const converted = turnsToMessages(data.turns);
      setTurnStates(converted.states);
      setLoadState("ready");
      return converted.messages;
    } catch {
      setLoadState("error");
      return null;
    }
  }, []);

  const { messages, setMessages, status, sendMessage, stop } = useChat({
    transport,
    onFinish({ isAbort, isDisconnect, isError }) {
      if (isAbort) setNotice("Respuesta detenida.");
      else if (isDisconnect || isError) setNotice("No se pudo generar la respuesta.");
      else setNotice("Respuesta completada.");
      const id = activeChatIdRef.current;
      if (id) {
        void loadThread(id).then((loaded) => {
          if (loaded) setMessages(loaded);
        });
      }
      onRefreshChats();
    },
    onError() {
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

  const busy = status === "submitted" || status === "streaming";
  const lastTurn = lastTurns.at(-1);
  const lastFailedOrStopped =
    lastTurn !== undefined &&
    (lastTurn.state === "cancelled" || lastTurn.state === "failed" || lastTurn.state === "interrupted");
  const canRetry = !busy && (status === "error" || notice === "Respuesta detenida." || lastFailedOrStopped);

  async function submitPrompt(text: string) {
    const prompt = text.trim();
    if (busy || !prompt) return;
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
    setNotice("Generando respuesta…");
    void sendMessage({ text: prompt });
  }

  function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const prompt = draft.trim();
    if (busy || !prompt) return;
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
    void submitPrompt(prompt);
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
        <h1 id="denied-heading">Chat no disponible</h1>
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
        <h1>No se pudo cargar el chat</h1>
        <button type="button" className="primary" onClick={onBackToChats}>
          Volver a tus chats
        </button>
      </section>
    );
  }

  return (
    <>
      <div className="conversation">
        {messages.length === 0 ? (
          <section className="empty" aria-labelledby="chat-heading">
            <p className="eyebrow">Nuevo chat</p>
            <h1 id="chat-heading">¿En qué puedo ayudarte?</h1>
            <p className="muted">Escribe una pregunta o empieza con una idea.</p>
            <div className="suggestions">
              {suggestions.map((prompt) => (
                <button key={prompt} type="button" onClick={() => setDraft(prompt)}>
                  {prompt}
                </button>
              ))}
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
                    <p className="eyebrow">{message.role === "user" ? "Tú" : "Asistente"}</p>
                    {state && state !== "completed" && (
                      <span className={`turn-badge is-${state}`}>{turnStateLabel[state]}</span>
                    )}
                  </div>
                  <MessageContent>
                    {text || (state && state !== "completed" ? "Sin respuesta completa." : "")}
                  </MessageContent>
                </Message>
              );
            })}
          </section>
        )}
      </div>
      <form className="composer" onSubmit={send}>
        <label htmlFor="prompt">Tu mensaje</label>
        <textarea
          id="prompt"
          value={draft}
          maxLength={2000}
          placeholder="Escribe un mensaje…"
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
          {canRetry && (
            <button type="button" onClick={retry}>
              Reintentar
            </button>
          )}
          <button
            className="primary"
            type={busy ? "button" : "submit"}
            aria-disabled={!busy && !draft.trim()}
            onClick={() => {
              if (busy) void stop();
            }}
          >
            {busy ? "Detener" : "Enviar"}
          </button>
        </div>
      </form>
    </>
  );
}

function Shell() {
  const [session, setSession] = useState<"loading" | "signed-in" | "signed-out" | "error">("loading");
  const [logoutError, setLogoutError] = useState(false);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [activeChatId, setActiveChatId] = useState<string | null>(() => chatIdFromPath(window.location.pathname));
  const [threadKey, setThreadKey] = useState<string>(() => chatIdFromPath(window.location.pathname) ?? "new");
  const [railOpen, setRailOpen] = useState(false);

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
    void fetch("/shell/api/workspaces")
      .then((response) => (response.ok ? response.json() : null))
      .then((data: { workspaces: Workspace[] } | null) => {
        if (!data) return;
        setWorkspaces(data.workspaces);
        const first = data.workspaces[0]?.id ?? null;
        setWorkspaceId((current) => current ?? first);
      });
    void refreshChats();
  }, [session, refreshChats]);

  useEffect(() => {
    const onPopState = () => {
      const id = chatIdFromPath(window.location.pathname);
      setActiveChatId(id);
      setThreadKey(id ?? `new-${Date.now()}`);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  function navigateTo(chatId: string | null) {
    const nextPath = chatId ? `/shell/chats/${chatId}` : "/shell";
    if (window.location.pathname !== nextPath) window.history.pushState(null, "", nextPath);
    setActiveChatId(chatId);
    setThreadKey(chatId ?? `new-${Date.now()}`);
    setRailOpen(false);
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
            <span aria-hidden="true">✦</span> ag-os
          </span>
        </div>
        {session === "signed-in" && (
          <button type="button" onClick={() => void signOut()}>
            Cerrar sesión
          </button>
        )}
      </header>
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
          </aside>
          <main>
            {logoutError && <p role="alert">No se pudo cerrar la sesión.</p>}
            <ChatThread
              key={threadKey}
              chatId={activeChatId}
              workspaceId={workspaceId}
              onChatCreated={(chat) => {
                window.history.pushState(null, "", `/shell/chats/${chat.id}`);
                setActiveChatId(chat.id);
                setChats((prev) => [chat, ...prev.filter((item) => item.id !== chat.id)]);
              }}
              onRefreshChats={() => void refreshChats(workspaces.length > 1 ? workspaceId : null)}
              onBackToChats={() => navigateTo(null)}
            />
          </main>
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
if (root) createRoot(root).render(<Shell />);
