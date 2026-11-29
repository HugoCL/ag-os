import { defaultPreset, presets } from "virtual:ag-os-theme";
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport } from "ai";
import { type FormEvent, type Ref, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Message, MessageContent } from "./message";
import { restoreTheme, saveTheme, type ThemeMode, type ThemeSelection, themeModes, themeStorageKey } from "./theme.ts";
import { UiSurfacePart } from "./ui-surface-part";
import "virtual:ag-os-theme.css";
import "./theme.css";

const loginPath = "/auth/shell/login";
const suggestions = ["Ayúdame a organizar mis ideas", "Explícame algo nuevo", "Dame ideas para empezar"];
const transport = new DefaultChatTransport({
  api: "/shell/chat",
  prepareSendMessagesRequest({ messages }) {
    const user = messages.findLast((message) => message.role === "user");
    const prompt = user?.parts.map((part) => (part.type === "text" ? part.text : "")).join("");
    return { body: { prompt } };
  },
});

function Chat() {
  const conversation = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLFormElement>(null);
  const [draft, setDraft] = useState("");
  const [notice, setNotice] = useState("");
  const { messages, status, sendMessage, regenerate, stop } = useChat({
    transport,
    onFinish({ isAbort, isDisconnect, isError }) {
      if (isAbort) setNotice("Respuesta detenida.");
      else if (isDisconnect || isError) setNotice("No se pudo generar la respuesta.");
      else setNotice("Respuesta completada.");
    },
  });
  useEffect(() => {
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
      if (following) page.scrollTop = page.scrollHeight;
    });

    window.addEventListener("scroll", updateFollowing, { passive: true });
    observer.observe(transcript);
    observer.observe(form);
    return () => {
      observer.disconnect();
      window.removeEventListener("scroll", updateFollowing);
    };
  }, []);

  const busy = status === "submitted" || status === "streaming";
  const canRetry = status === "error" || notice === "Respuesta detenida.";
  function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !draft.trim()) return;
    setNotice("Generando respuesta…");
    void sendMessage({ text: draft.trim() });
    setDraft("");
  }

  return (
    <>
      <div className="conversation" ref={conversation}>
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
            {messages.map((message) => (
              <Message key={message.id} from={message.role}>
                <p className="eyebrow">{message.role === "user" ? "Tú" : "Asistente"}</p>
                <MessageContent>
                  {message.parts.map((part) => (part.type === "text" ? part.text : "")).join("")}
                </MessageContent>
                {message.role === "assistant" &&
                  message.parts.map((part) =>
                    part.type === "tool-displayUi" ? <UiSurfacePart key={part.toolCallId} part={part} /> : null,
                  )}
              </Message>
            ))}
          </section>
        )}
      </div>
      <form className="composer" ref={composer} onSubmit={send}>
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
          {canRetry && !busy && (
            <button
              type="button"
              onClick={() => {
                setNotice("Generando respuesta…");
                void regenerate();
              }}
            >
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
  useEffect(() => {
    fetch("/shell/session")
      .then((response) => setSession(response.ok ? "signed-in" : response.status === 401 ? "signed-out" : "error"))
      .catch(() => setSession("error"));
  }, []);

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
        <span className="brand">
          <img src={brand.logo} alt="" width="32" height="32" />
          {brand.name}
        </span>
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
      <main>
        {logoutError && <p role="alert">No se pudo cerrar la sesión.</p>}
        {session === "signed-in" ? (
          <Chat />
        ) : (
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
        )}
      </main>
    </>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<Shell />);
