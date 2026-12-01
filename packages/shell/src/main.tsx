import { defaultPreset, presets } from "virtual:ag-os-theme";
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport, type UIMessage } from "ai";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { UiSurfaceV1 } from "../../agent/src/ui-surface";
import { AgentList } from "./agents";
import { type AppDraft, AppDraftPanel, AppList, type AppSummary, RunningApp } from "./apps";
import { ShareDialog, SharedBlueprint, SharedChat, type ShareTarget } from "./chat-sharing";
import {
  destinationPath,
  destinationTitle,
  leaveGuard,
  type Named,
  promoteDraft,
  railCurrent,
  viewAt,
} from "./destination.ts";
import { draftFocus, rejectedPrompt } from "./draft.ts";
import { SourceCitations, type SourceLabel, type SourceParts, SourcePicker } from "./source-parts";
import { type SourceSelection, scopeSourceSelection, sourcesForRetry } from "./source-selection.ts";
import { restoreTheme, saveTheme, type ThemeSelection, themeStorageKey } from "./theme.ts";
import { renderTool } from "./tool-parts";
import {
  Action,
  Actions,
  Button,
  Card,
  Conversation,
  ConversationEmptyState,
  Dialog,
  Loader,
  Message,
  MessageContent,
  MessageParts,
  PromptInput,
  Rail,
  type RailItem,
  Select,
  ShellFrame,
  Shimmer,
  Suggestions,
  ThemeSettings,
  type TurnState,
  useCopy,
} from "./ui";
import "virtual:ag-os-theme.css";
import "./flow-proposals.css";
import "./signed-out.css";

const loginPath = "/auth/shell/login";
/** The width at which an open draft replaces the chat. Same value as `ui.css`. */
const draftReplacesChat = "(width <= 900px)";
const subscribeDraftNarrow = (notify: () => void) => {
  const query = window.matchMedia(draftReplacesChat);
  query.addEventListener("change", notify);
  return () => query.removeEventListener("change", notify);
};
const isDraftNarrow = () => window.matchMedia(draftReplacesChat).matches;
const suggestions = ["Ayúdame a organizar mis ideas", "Explícame algo nuevo", "Dame ideas para empezar"];

type Workspace = { id: string; name: string };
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
  displaySurfaces: UiSurfaceV1[];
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

type FlowProposalSummary = {
  id: string;
  state: "proposed" | "cancelled" | "confirmed";
  flowId: string | null;
  steps: number;
  trigger: string;
};

const proposalTrigger: Record<string, string> = {
  "trigger.manual": "Se inicia a mano",
  "trigger.schedule": "Se inicia con un horario",
  "trigger.change": "Se inicia con un cambio de datos",
};

/** What the agent proposed in this chat: a pending proposal opens on the canvas, and a confirmed one opens its flow. */
function FlowProposals({ proposals, onOpen }: { proposals: FlowProposalSummary[]; onOpen: (path: string) => void }) {
  const shown = proposals.filter(({ state }) => state !== "cancelled");
  if (shown.length === 0) return null;
  return (
    <ul className="flow-proposals" aria-label="Flujos propuestos">
      {shown.map((proposal) => {
        const path =
          proposal.state === "confirmed" && proposal.flowId
            ? `/shell/flows/${proposal.flowId}`
            : destinationPath({ kind: "flows", proposalId: proposal.id });
        const steps = `${proposal.steps} ${proposal.steps === 1 ? "paso" : "pasos"}`;
        return (
          <li key={proposal.id}>
            <Card
              title={proposal.state === "confirmed" ? "Flujo confirmado" : "Propuesta de flujo"}
              description={`${proposalTrigger[proposal.trigger] ?? "Flujo"} · ${steps}`}
              action={
                // A link, so a modified click opens the canvas in a new tab; a plain click stays in the Shell.
                <a
                  className={`ag-btn ag-btn-md ag-btn-${proposal.state === "confirmed" ? "outline" : "default"}`}
                  href={path}
                  onClick={(event) => {
                    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                    event.preventDefault();
                    onOpen(path);
                  }}
                >
                  {proposal.state === "confirmed" ? "Abrir flujo" : "Revisar flujo"}
                </a>
              }
            />
          </li>
        );
      })}
    </ul>
  );
}

const textOf = (message: ShellMessage) => message.parts.map((part) => (part.type === "text" ? part.text : "")).join("");

const agentsPath = destinationPath({ kind: "agents" });
const flowsPath = destinationPath({ kind: "flows" });
// Flujos loads on its first visit, so the chat does not download the canvas.
const FlowList = lazy(() => import("./flows").then((module) => ({ default: module.FlowList })));
const FlowEditor = lazy(() => import("./flows").then((module) => ({ default: module.FlowEditor })));
const FlowProposalEditor = lazy(() => import("./flows").then((module) => ({ default: module.FlowProposalEditor })));
const createAppPath = destinationPath({ kind: "new-chat", appBrief: true });

const viewHere = (navigation: number) => viewAt(window.location.pathname, window.location.search, navigation);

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
    if (
      turn.assistantMessage !== null ||
      turn.displaySurfaces.length ||
      turn.state !== "completed" ||
      turn.references?.length
    ) {
      messages.push({
        id: assistantId,
        role: "assistant",
        parts: [
          { type: "text", text: turn.assistantMessage ?? "" },
          ...turn.displaySurfaces.map((surface, index) => ({
            type: "tool-displayUi" as const,
            state: "output-available" as const,
            toolCallId: `${assistantId}-display-${index}`,
            input: surface,
            output: surface,
          })),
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
  onOpen: (path: string) => void;
};

function ChatThread({
  chatId,
  workspaceId,
  appBrief,
  focusHeading,
  onChatCreated,
  onRefreshChats,
  onBackToChats,
  onOpen,
}: ThreadProps) {
  const conversation = useRef<HTMLElement>(null);
  const headingFocusPending = useRef(focusHeading);
  const composer = useRef<HTMLFormElement>(null);
  const [draft, setDraft] = useState("");
  const [notice, setNotice] = useState("");
  const [loadState, setLoadState] = useState<"ready" | "loading" | "denied" | "error">(chatId ? "loading" : "ready");
  const [turnStates, setTurnStates] = useState<Record<string, TurnState>>({});
  const [lastTurns, setLastTurns] = useState<ChatTurn[]>([]);
  const [appDrafts, setAppDrafts] = useState<AppDraft[]>([]);
  const [flowProposals, setFlowProposals] = useState<FlowProposalSummary[]>([]);
  const [externallySourced, setExternallySourced] = useState(false);
  const [agent, setAgent] = useState<ChatAgent | null>(null);
  const [draftOpen, setDraftOpen] = useState(false);
  const draftOpener = useRef<HTMLButtonElement>(null);
  const chatLayout = useRef<HTMLDivElement | null>(null);
  const draftNarrow = useSyncExternalStore(subscribeDraftNarrow, isDraftNarrow);
  const draftLayout = useRef({ narrow: draftNarrow, open: draftOpen });
  // Chromium drops focus from a control the crossing hides before any resize or media event fires.
  const droppedFromLayout = useRef(false);
  // A ref callback, because the layout mounts only once the chat has loaded.
  const watchLayout = useCallback((element: HTMLDivElement) => {
    chatLayout.current = element;
    const noteDrop = (event: FocusEvent) => {
      const control = event.target instanceof HTMLElement ? event.target : null;
      if (!event.relatedTarget && control && !control.checkVisibility()) droppedFromLayout.current = true;
    };
    const noteFocus = () => {
      droppedFromLayout.current = false;
    };
    element.addEventListener("focusout", noteDrop);
    element.addEventListener("focusin", noteFocus);
    return () => {
      chatLayout.current = null;
      element.removeEventListener("focusout", noteDrop);
      element.removeEventListener("focusin", noteFocus);
    };
  }, []);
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
          const prompt = user ? textOf(user) : "";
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
        flowProposals?: FlowProposalSummary[];
        agent: ChatAgent | null;
      };
      setAgent(data.agent);
      if (data.agent?.enabled === false) setNotice("Este agente fue desactivado.");
      else if (data.agent?.sources.length && data.turns.length === 0) {
        setSourceSelection({ workspaceId: null, ids: data.agent.sources });
      }
      setLastTurns(data.turns);
      setAppDrafts(data.drafts);
      setFlowProposals(data.flowProposals ?? []);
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
      setFlowProposals([]);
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

  const started = messages.length > 0;
  useEffect(() => {
    if (loadState !== "ready" || !started) return;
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
  }, [loadState, started]);

  useEffect(() => {
    if (loadState === "loading" || !headingFocusPending.current) return;
    headingFocusPending.current = false;
    const heading = { ready: "chat-heading", denied: "denied-heading", error: "error-heading" }[loadState];
    document.getElementById(heading)?.focus({ preventScroll: true });
  }, [loadState]);

  useEffect(() => {
    if (!draftOpen) return;
    document.getElementById("app-draft-heading")?.focus({ preventScroll: true });
    if (window.matchMedia(draftReplacesChat).matches) window.scrollTo(0, 0);
  }, [draftOpen]);

  useEffect(() => {
    const now = { narrow: draftNarrow, open: draftOpen };
    const active = document.activeElement;
    const hidden = droppedFromLayout.current
      ? active === document.body
      : active instanceof HTMLElement && Boolean(chatLayout.current?.contains(active)) && !active.checkVisibility();
    const target = appDraft ? draftFocus(draftLayout.current, now, hidden) : null;
    draftLayout.current = now;
    if (target) droppedFromLayout.current = false;
    if (target === "opener") draftOpener.current?.focus();
    if (target === "heading") document.getElementById("app-draft-heading")?.focus({ preventScroll: true });
  }, [draftNarrow, draftOpen, appDraft]);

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

  function send(prompt: string) {
    setDraft("");
    void submitPrompt(prompt);
  }

  function retry() {
    const lastUser = messages.findLast((message) => message.role === "user");
    const prompt = lastTurn?.userMessage ?? (lastUser ? textOf(lastUser) : "");
    if (!prompt.trim()) return;
    void submitPrompt(prompt, sourcesForRetry(scopedSelection.ids, lastTurn?.sourceIds));
  }

  if (loadState === "loading") {
    return (
      <div className="ag-empty">
        <p className="ag-loading">
          <Loader label="Cargando conversación…" />
          <span aria-hidden="true">Cargando conversación…</span>
        </p>
      </div>
    );
  }

  if (loadState === "denied") {
    return (
      <ConversationEmptyState
        role="alert"
        eyebrow="Acceso denegado"
        titleId="denied-heading"
        title={<em>Chat no disponible</em>}
        description="No tienes permiso para ver este chat o ya no existe."
      >
        <Button onClick={onBackToChats}>Volver a tus chats</Button>
      </ConversationEmptyState>
    );
  }

  if (loadState === "error") {
    return (
      <ConversationEmptyState
        role="alert"
        eyebrow="Error"
        titleId="error-heading"
        title={<em>No se pudo cargar el chat</em>}
      >
        <Button onClick={onBackToChats}>Volver a tus chats</Button>
      </ConversationEmptyState>
    );
  }

  const lastMessage = messages.at(-1);
  return (
    <div
      ref={watchLayout}
      className="ag-chat-layout"
      data-draft={appDraft ? (draftOpen ? "open" : "closed") : undefined}
    >
      <div className="ag-chat-thread">
        {started ? (
          <Conversation ref={conversation}>
            {messages.map((message) => {
              const live = busy && message === lastMessage && message.role === "assistant";
              const state = turnStates[message.id] ?? (live ? "streaming" : undefined);
              const unfinished = state !== undefined && state !== "completed";
              const text = textOf(message);
              return (
                <Message
                  key={message.id}
                  from={message.role}
                  name={message.role === "assistant" ? agent?.name : undefined}
                  state={state}
                >
                  <MessageParts
                    message={message}
                    renderTool={renderTool}
                    renderData={(part) =>
                      part.type === "data-sources" ? (
                        <SourceCitations
                          {...part.data}
                          chatId={chatId}
                          onDraft={(draft) => {
                            setAppDrafts((current) => [...current, draft]);
                            setDraftOpen(true);
                          }}
                        />
                      ) : null
                    }
                  />
                  {!text.trim() &&
                    (live ? (
                      <Shimmer live={false} />
                    ) : (
                      unfinished && <MessageContent className="ag-muted">Sin respuesta completa.</MessageContent>
                    ))}
                  {message.role === "assistant" && text.trim() && !unfinished && <CopyReply text={text} />}
                </Message>
              );
            })}
            {busy && lastMessage?.role !== "assistant" && (
              <Message from="assistant" name={agent?.name} state="streaming">
                <Shimmer live={false} />
              </Message>
            )}
            {!busy && <FlowProposals proposals={flowProposals} onOpen={onOpen} />}
          </Conversation>
        ) : (
          <ConversationEmptyState
            eyebrow={agent?.name ?? "Nuevo chat"}
            titleId="chat-heading"
            title={
              appBrief ? (
                <>
                  ¿Qué app quieres <em>crear?</em>
                </>
              ) : undefined
            }
            description={
              appBrief ? "Describe la lista de tareas que necesitas." : "Escribe una pregunta o empieza con una idea."
            }
          >
            <Suggestions
              items={appBrief ? ["Crea una app de lista para la mudanza"] : (agent?.starters ?? suggestions)}
              onSelect={setDraft}
            />
          </ConversationEmptyState>
        )}
        {appDraft && (
          <Button
            ref={draftOpener}
            variant="outline"
            size="sm"
            className="ag-draft-open"
            onClick={() => setDraftOpen(true)}
          >
            Ver app en borrador
          </Button>
        )}
        <PromptInput
          ref={composer}
          value={draft}
          onChange={setDraft}
          onSubmit={send}
          onStop={() => void stop()}
          onRetry={canRetry ? retry : undefined}
          status={status}
          disabled={agentOff}
          placeholder={appBrief && !started ? "Describe tu app…" : "Escribe un mensaje…"}
          notice={notice}
          tools={
            <SourcePicker
              chatId={chatId}
              workspaceId={workspaceId}
              selected={scopedSelection.ids ?? []}
              unavailable={agent?.unavailableSources ?? 0}
              onSelect={setSelectedSources}
              disabled={busy}
            />
          }
        />
      </div>
      {appDraft && (
        <AppDraftPanel
          key={appDraft.id}
          draft={appDraft}
          externallySourced={externallySourced}
          onBack={() => {
            // The control that was pressed is hidden now: focus goes to the one that opens the draft again.
            flushSync(() => setDraftOpen(false));
            draftOpener.current?.focus();
          }}
          onCancel={() => {
            flushSync(() => {
              setAppDrafts((current) => current.filter(({ id }) => id !== appDraft.id));
              setDraftOpen(false);
              setNotice("Borrador cancelado.");
            });
            composer.current?.querySelector("textarea")?.focus();
          }}
        />
      )}
    </div>
  );
}

function CopyReply({ text }: { text: string }) {
  const [copied, copy] = useCopy();
  return (
    <Actions>
      <Action
        icon={copied ? "check" : "copy"}
        label={copied ? "Copiado" : "Copiar respuesta"}
        onClick={() => void copy(text)}
      />
    </Actions>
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
  const [view, setView] = useState(() => viewHere(0));
  // The latest view, for a chat whose creation returns after the person moved on.
  const viewRef = useRef(view);
  const { destination } = view;
  const [railOpen, setRailOpen] = useState(false);
  const [shareDialog, setShareDialog] = useState<ShareTarget>();
  const [openApp, setOpenApp] = useState<Named>();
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
    viewRef.current = viewHere(navigation.current);
    setView(viewRef.current);
    setHeadingFocusChatId(undefined);
    setRailOpen(false);
    if (viewRef.current.destination.kind === "apps") loadApps();
  }, [loadApps]);

  // A flow with unsaved changes asks before any in-Shell navigation, the browser's back and forward, a reload, and a
  // sign-out included. Every history entry the Shell adds goes through the guard, which numbers it.
  const [guard] = useState(() =>
    leaveGuard(
      window.history,
      (message) => window.confirm(message),
      () => destinationPath(viewRef.current.destination),
    ),
  );
  const markUnsavedFlow = useCallback((unsaved: boolean) => guard.mark(unsaved), [guard]);

  useEffect(() => {
    const popped = (event: PopStateEvent) => {
      if (guard.popped(event.state)) showLocation();
    };
    const warn = (event: BeforeUnloadEvent) => {
      if (guard.warnsOnUnload()) event.preventDefault();
    };
    window.addEventListener("popstate", popped);
    window.addEventListener("beforeunload", warn);
    return () => {
      window.removeEventListener("popstate", popped);
      window.removeEventListener("beforeunload", warn);
    };
  }, [guard, showLocation]);

  /** A chat or flow created with no workspace selected landed in the personal one, which the Shell now selects. */
  function adoptWorkspace(id: string) {
    if (workspaceId !== null) return;
    setWorkspaceId(id);
    if (workspaces.some((workspace) => workspace.id === id)) return;
    void fetch("/shell/api/workspaces")
      .then((response) => (response.ok ? response.json() : null))
      .then((data: { workspaces: Workspace[] } | null) => {
        if (data) setWorkspaces(data.workspaces);
      })
      .catch(() => {});
  }

  function go(path: string, replace = false) {
    const current = window.location.pathname + window.location.search;
    if (current !== path && !guard.mayLeave()) return;
    if (replace) guard.replace(path);
    else if (current !== path) guard.push(path);
    showLocation();
  }

  /** A new chat's first message created it. While its draft is still the view, its URL replaces the draft's. */
  function showCreatedChat(thread: string, chat: ChatSummary) {
    adoptWorkspace(chat.workspaceId);
    const promoted = promoteDraft(viewRef.current, thread, chat.id);
    if (!promoted) return;
    guard.push(destinationPath(promoted.destination));
    viewRef.current = promoted;
    setView(promoted);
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
      adoptWorkspace(chat.workspaceId);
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

  // An unsaved flow asks before the request: Cancelar keeps the session, so Guardar still works.
  async function signOut() {
    const outcome = await guard.signOut(async () => {
      try {
        const response = await fetch("/auth/logout", { method: "POST" });
        return response.ok || response.status === 401;
      } catch {
        return false;
      }
    });
    if (outcome === "signed-out") window.location.replace("/shell");
    else if (outcome === "failed") failSignOut();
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
          <section className="signed-out" aria-labelledby="welcome-heading">
            <p className="signed-out-eyebrow">Chat</p>
            <h1 id="welcome-heading">Te damos la bienvenida</h1>
            {session === "loading" && <p role="status">Comprobando la sesión…</p>}
            {session === "error" && <p role="alert">No se pudo comprobar la sesión.</p>}
            {session !== "loading" && (
              <>
                <p className="ag-muted">Inicia sesión para conversar con el asistente.</p>
                <a className="signed-out-login" href={loginPath}>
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
        title={destinationTitle(destination, railChats, railApps, openApp)}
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
            views={[
              { id: "agents", title: "Agentes", href: agentsPath },
              { id: "flows", title: "Flujos", href: flowsPath },
            ]}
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
        ) : destination.kind === "flows" || destination.kind === "flow" ? (
          <Suspense
            fallback={
              <p role="status" className="ag-hint">
                Cargando Flujos…
              </p>
            }
          >
            {destination.kind === "flows" && destination.proposalId ? (
              <FlowProposalEditor
                key={destination.proposalId}
                proposalId={destination.proposalId}
                onConfirmed={(id, replace) => go(`${flowsPath}/${id}`, replace)}
                onBack={(chatId) => go(chatId ? `/shell/chats/${chatId}` : flowsPath)}
                onUnsavedChange={markUnsavedFlow}
              />
            ) : destination.kind === "flows" ? (
              <FlowList
                key={workspaceId ?? ""}
                workspaceId={workspaceId}
                onOpen={(id, flowWorkspace) => {
                  adoptWorkspace(flowWorkspace);
                  go(`${flowsPath}/${id}`);
                }}
              />
            ) : (
              <FlowEditor
                key={destination.flowId}
                flowId={destination.flowId}
                onBack={() => go(flowsPath)}
                onUnsavedChange={markUnsavedFlow}
              />
            )}
          </Suspense>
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
            onLoad={setOpenApp}
          />
        ) : (
          <ChatThread
            key={view.thread}
            chatId={destination.kind === "chat" ? destination.chatId : null}
            workspaceId={workspaceId}
            appBrief={appDraftEnabled && destination.kind === "new-chat" && destination.appBrief}
            focusHeading={destination.kind === "chat" && headingFocusChatId === destination.chatId}
            onChatCreated={(chat) => showCreatedChat(view.thread, chat)}
            onRefreshChats={() => void refreshChats(workspaces.length > 1 ? workspaceId : null)}
            onBackToChats={() => go("/shell")}
            onOpen={go}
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
  const brand = presets.find(({ id }) => id === document.documentElement.dataset.theme) ?? presets[0];
  createRoot(root).render(
    sharedId ? (
      shareKind === "blueprints" ? (
        <SharedBlueprint id={sharedId} loginPath={loginPath} brand={brand} />
      ) : (
        <SharedChat id={sharedId} loginPath={loginPath} brand={brand} />
      )
    ) : (
      <Shell />
    ),
  );
}
