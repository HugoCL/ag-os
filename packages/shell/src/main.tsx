import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport } from "ai";
import { type FormEvent, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Message, MessageContent } from "./message";
import { UiSurfacePart } from "./ui-surface-part";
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

function Shell() {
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
          <span aria-hidden="true">✦</span> ag-os
        </span>
        {session === "signed-in" && (
          <button type="button" onClick={() => void signOut()}>
            Cerrar sesión
          </button>
        )}
      </header>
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
