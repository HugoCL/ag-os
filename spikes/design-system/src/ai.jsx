import { Avatar, Badge, Button, Icon, Select, Status, cx, useControllable } from "./primitives.jsx";
import { UiSurface } from "./genui.jsx";

const { useState, useRef, useEffect, useId } = React;

/* ---------- Disclosure: the one collapsible every AI element shares ---------- */

function Disclosure({ open, defaultOpen = false, onOpenChange, className, icon, label, meta, children }) {
  const [isOpen, setOpen] = useControllable(open, defaultOpen, onOpenChange);
  const id = useId();
  return (
    <div className={cx("ag-disclosure", className)} data-open={isOpen || undefined}>
      <button type="button" className="ag-disclosure-trigger" aria-expanded={isOpen} aria-controls={id} onClick={() => setOpen(!isOpen)}>
        {icon ? <Icon name={icon} /> : null}
        <span className="ag-disclosure-label">{label}</span>
        {meta}
        <Icon name="chevron-down" className="ag-disclosure-chevron" />
      </button>
      {isOpen ? (
        <div className="ag-disclosure-content" id={id}>
          {children}
        </div>
      ) : null}
    </div>
  );
}

/* ---------- Loader, Shimmer ---------- */

export function Loader({ size = 16, label = "Cargando…", className }) {
  return (
    <span className={cx("ag-loader", className)} role="status">
      <Icon name="loader-circle" size={size} className="ag-spin" />
      <span className="ag-sr">{label}</span>
    </span>
  );
}

export function Shimmer({ children = "Generando respuesta…", className }) {
  return (
    <span className={cx("ag-shimmer", className)} role="status">
      {children}
    </span>
  );
}

/* ---------- CodeBlock ---------- */

export function CodeBlock({ code = "", language, filename, onCopy, className }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    try {
      navigator.clipboard?.writeText(code);
    } catch {}
    setCopied(true);
    if (onCopy) onCopy(code);
    setTimeout(() => setCopied(false), 1600);
  };
  return (
    <figure className={cx("ag-code", className)}>
      <figcaption className="ag-code-bar">
        <span className="ag-code-name">{filename || language || "código"}</span>
        <Button variant="ghost" size="sm" icon={copied ? "check" : "copy"} onClick={copy}>
          {copied ? "Copiado" : "Copiar"}
        </Button>
      </figcaption>
      <pre tabIndex={0}>
        <code>{code}</code>
      </pre>
    </figure>
  );
}

/* ---------- Response: a small, safe Markdown renderer for streamed text ---------- */

function inline(text, key) {
  const out = [];
  const pattern = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*\s][^*]*\*)|(\[[^\]]+\]\((https?:\/\/[^\s)]+)\))/g;
  let last = 0;
  let match = pattern.exec(text);
  while (match) {
    if (match.index > last) out.push(text.slice(last, match.index));
    const token = match[0];
    const k = `${key}-${match.index}`;
    if (match[1]) out.push(<code key={k} className="ag-inline-code">{token.slice(1, -1)}</code>);
    else if (match[2]) out.push(<strong key={k}>{token.slice(2, -2)}</strong>);
    else if (match[3]) out.push(<em key={k}>{token.slice(1, -1)}</em>);
    else
      out.push(
        <a key={k} href={match[5]} target="_blank" rel="noreferrer noopener">
          {token.slice(1, token.indexOf("]"))}
        </a>,
      );
    last = match.index + token.length;
    match = pattern.exec(text);
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const cells = (line) => line.trim().replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim());

function blocks(markdown) {
  const lines = markdown.replace(/\r/g, "").split("\n");
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = /^```(\S*)/.exec(line);
    if (fence) {
      const body = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i])) body.push(lines[i++]);
      i++;
      out.push({ type: "code", language: fence[1], code: body.join("\n") });
    } else if (/^#{1,4}\s/.test(line)) {
      out.push({ type: "heading", level: line.indexOf(" "), text: line.replace(/^#+\s/, "") });
      i++;
    } else if (/^\s*([-*]|\d+\.)\s/.test(line)) {
      const ordered = /^\s*\d+\./.test(line);
      const items = [];
      while (i < lines.length && /^\s*([-*]|\d+\.)\s/.test(lines[i])) items.push(lines[i++].replace(/^\s*([-*]|\d+\.)\s/, ""));
      out.push({ type: "list", ordered, items });
    } else if (/^>\s?/.test(line)) {
      const quote = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) quote.push(lines[i++].replace(/^>\s?/, ""));
      out.push({ type: "quote", text: quote.join(" ") });
    } else if (/^\|.*\|\s*$/.test(line) && /^\|[\s:|-]+\|\s*$/.test(lines[i + 1] || "")) {
      const head = cells(line);
      const rows = [];
      i += 2;
      while (i < lines.length && /^\|.*\|\s*$/.test(lines[i])) rows.push(cells(lines[i++]));
      out.push({ type: "table", head, rows });
    } else if (!line.trim()) {
      i++;
    } else {
      const text = [];
      while (i < lines.length && lines[i].trim() && !/^(```|#{1,4}\s|>\s?|\s*([-*]|\d+\.)\s|\|)/.test(lines[i])) text.push(lines[i++]);
      if (!text.length) text.push(lines[i++]);
      out.push({ type: "text", text: text.join("\n") });
    }
  }
  return out;
}

export function Response({ children = "", className }) {
  const source = typeof children === "string" ? children : Array.isArray(children) ? children.join("") : "";
  return (
    <div className={cx("ag-response", className)}>
      {blocks(source).map((block, index) => {
        const key = `b${index}`;
        if (block.type === "code") return <CodeBlock key={key} code={block.code} language={block.language} />;
        if (block.type === "heading") {
          const Tag = `h${Math.min(block.level + 2, 6)}`;
          return <Tag key={key}>{inline(block.text, key)}</Tag>;
        }
        if (block.type === "list") {
          const Tag = block.ordered ? "ol" : "ul";
          return (
            <Tag key={key}>
              {block.items.map((item, n) => (
                <li key={`${key}-${n}`}>{inline(item, `${key}-${n}`)}</li>
              ))}
            </Tag>
          );
        }
        if (block.type === "quote") return <blockquote key={key}>{inline(block.text, key)}</blockquote>;
        if (block.type === "table")
          return (
            <div key={key} className="ag-table-scroll">
              <table className="ag-table">
                <thead>
                  <tr>
                    {block.head.map((cell, n) => (
                      <th key={n} scope="col">{inline(cell, `${key}-h${n}`)}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {block.rows.map((row, r) => (
                    <tr key={r}>
                      {row.map((cell, n) => (
                        <td key={n}>{inline(cell, `${key}-${r}-${n}`)}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        return <p key={key}>{inline(block.text, key)}</p>;
      })}
    </div>
  );
}

/* ---------- Conversation ---------- */

export function Conversation({ label = "Conversación", className, children, ...props }) {
  const ref = useRef(null);
  const [atEnd, setAtEnd] = useState(true);
  const stick = useRef(true);
  const check = () => {
    const node = ref.current;
    if (!node) return;
    const end = node.scrollHeight - node.clientHeight - node.scrollTop < 48;
    stick.current = end;
    setAtEnd(end);
  };
  useEffect(() => {
    const node = ref.current;
    if (node && stick.current) node.scrollTop = node.scrollHeight;
  });
  return (
    <div className={cx("ag-conversation", className)} {...props}>
      <section className="ag-conversation-scroll" ref={ref} onScroll={check} aria-label={label} tabIndex={0}>
        <div className="ag-transcript">{children}</div>
      </section>
      {atEnd ? null : (
        <Button
          variant="outline"
          size="icon"
          className="ag-conversation-end"
          aria-label="Ir al final"
          onClick={() => ref.current?.scrollTo({ top: ref.current.scrollHeight, behavior: "smooth" })}
        >
          <Icon name="arrow-down" />
        </Button>
      )}
    </div>
  );
}

const emptyTitle = (
  <>
    ¿En qué puedo <em>ayudarte?</em>
  </>
);

export function ConversationEmptyState({ eyebrow = "Nuevo chat", title = emptyTitle, description, children, className }) {
  return (
    <section className={cx("ag-empty", className)}>
      <p className="ag-eyebrow">{eyebrow}</p>
      <h1 className="ag-empty-title">{title}</h1>
      {description ? <p className="ag-muted">{description}</p> : null}
      {children}
    </section>
  );
}

/* ---------- Suggestions ---------- */

export function Suggestions({ items = [], onSelect, label = "Sugerencias", className }) {
  return (
    <div className={cx("ag-suggestions", className)} role="group" aria-label={label}>
      {items.map((item) => (
        <button key={item} type="button" className="ag-suggestion" onClick={() => onSelect && onSelect(item)}>
          <span>{item}</span>
          <Icon name="arrow-up-right" size={14} />
        </button>
      ))}
    </div>
  );
}

/* ---------- TurnBadge: the state of a Turn, in the Shell's own words ---------- */

const turnStates = {
  streaming: { label: "En curso", tone: "primary" },
  cancelled: { label: "Detenida", tone: "neutral" },
  failed: { label: "Error", tone: "destructive" },
  interrupted: { label: "Interrumpida", tone: "warning" },
  completed: { label: "Completada", tone: "success" },
};

export function TurnBadge({ state = "streaming", className }) {
  const s = turnStates[state] || turnStates.streaming;
  return (
    <Badge tone={s.tone} className={cx(state === "streaming" && "ag-status-live", className)}>
      {s.label}
    </Badge>
  );
}

/* ---------- Message, Actions ---------- */

export function Message({ from = "assistant", name, state, avatar = from !== "user", className, children, ...props }) {
  const who = name || (from === "user" ? "Tú" : "Asistente");
  return (
    <article className={cx("ag-message", from === "user" ? "ag-message-user" : "ag-message-assistant", className)} {...props}>
      <header className="ag-message-header">
        {avatar ? <Avatar kind={from === "user" ? "user" : "agent"} name={from === "user" ? name : who} size={20} /> : null}
        <p className="ag-eyebrow">{who}</p>
        {state && state !== "completed" ? <TurnBadge state={state} /> : null}
      </header>
      {children}
    </article>
  );
}

export function MessageContent({ className, children, ...props }) {
  return (
    <div className={cx("ag-message-content", className)} {...props}>
      {children}
    </div>
  );
}

export function Actions({ label = "Acciones del mensaje", className, children }) {
  return (
    <div className={cx("ag-actions", className)} role="toolbar" aria-label={label}>
      {children}
    </div>
  );
}

export function Action({ icon, label, pressed, className, ...props }) {
  return (
    <Button variant="ghost" size="icon" className={cx("ag-action", className)} aria-label={label} title={label} aria-pressed={pressed} {...props}>
      <Icon name={icon} />
    </Button>
  );
}

/* ---------- Reasoning ---------- */

export function Reasoning({ isStreaming = false, duration, open, defaultOpen, onOpenChange, className, children }) {
  const label = isStreaming ? <Shimmer>Pensando…</Shimmer> : duration ? `Pensó durante ${duration} s` : "Razonamiento";
  return (
    <Disclosure className={cx("ag-reasoning", className)} label={label} open={open} defaultOpen={defaultOpen ?? isStreaming} onOpenChange={onOpenChange}>
      <div className="ag-reasoning-text">{children}</div>
    </Disclosure>
  );
}

/* ---------- Tool: one AI SDK ToolUIPart ---------- */

const toolStates = {
  "input-streaming": { label: "Preparando", tone: "neutral", live: true },
  "input-available": { label: "En curso", tone: "primary", live: true },
  "approval-requested": { label: "Espera aprobación", tone: "warning" },
  "approval-responded": { label: "Aprobada", tone: "primary" },
  "output-available": { label: "Completada", tone: "success" },
  "output-error": { label: "Error", tone: "destructive" },
  "output-denied": { label: "Denegada", tone: "neutral" },
};

const pretty = (value) => (typeof value === "string" ? value : JSON.stringify(value, null, 2));

export function Tool({ part, name, title, state, input, output, errorText, open, defaultOpen, onOpenChange, className, children }) {
  const p = part || {};
  const toolName = name || p.toolName || (p.type || "").replace(/^tool-/, "") || "herramienta";
  const current = state || p.state || "input-available";
  const s = toolStates[current] || toolStates["input-available"];
  const args = input !== undefined ? input : p.input;
  const result = output !== undefined ? output : p.output;
  const error = errorText || p.errorText;
  return (
    <Disclosure
      className={cx("ag-tool", className)}
      label={title || toolName}
      meta={
        <Status tone={s.tone} live={s.live}>
          {s.label}
        </Status>
      }
      open={open}
      defaultOpen={defaultOpen ?? current === "output-error"}
      onOpenChange={onOpenChange}
    >
      {args !== undefined ? (
        <div className="ag-tool-section">
          <p className="ag-label">Parámetros</p>
          <pre className="ag-tool-pre" tabIndex={0}>{pretty(args)}</pre>
        </div>
      ) : null}
      {error ? (
        <div className="ag-tool-section">
          <p className="ag-label">Error</p>
          <pre className="ag-tool-pre ag-tool-error" tabIndex={0}>{error}</pre>
        </div>
      ) : result !== undefined ? (
        <div className="ag-tool-section">
          <p className="ag-label">Resultado</p>
          {children || <pre className="ag-tool-pre" tabIndex={0}>{pretty(result)}</pre>}
        </div>
      ) : null}
    </Disclosure>
  );
}

/* ---------- Confirmation: an Action waiting for a person ---------- */

export function Confirmation({
  title,
  description,
  details = [],
  state = "approval-requested",
  approveLabel = "Aprobar",
  denyLabel = "Denegar",
  onApprove,
  onDeny,
  className,
}) {
  const pending = state === "approval-requested";
  const approved = state === "approved" || state === "approval-responded" || state === "output-available";
  return (
    <section className={cx("ag-confirmation", `ag-confirmation-${pending ? "pending" : approved ? "approved" : "denied"}`, className)}>
      <header className="ag-confirmation-header">
        <p className="ag-label ag-confirmation-label">
          <span className="ag-dot" />
          {pending ? "Acción pendiente" : approved ? "Acción aprobada" : "Acción denegada"}
        </p>
        <h3 className="ag-card-title">{title}</h3>
        {description ? <p className="ag-confirmation-text">{description}</p> : null}
      </header>
      {details.length ? (
        <dl className="ag-details">
          {details.map(([term, value]) => (
            <div key={term}>
              <dt>{term}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {pending ? (
        <div className="ag-confirmation-actions">
          <Button variant="outline" onClick={onDeny}>
            {denyLabel}
          </Button>
          <Button onClick={onApprove}>{approveLabel}</Button>
        </div>
      ) : null}
    </section>
  );
}

/* ---------- Sources, InlineCitation ---------- */

export function Sources({ sources = [], failures = [], open, defaultOpen, onOpenChange, className }) {
  const count = sources.length;
  return (
    <Disclosure
      className={cx("ag-sources", className)}
      label={count === 1 ? "1 fuente" : `${count} fuentes`}
      open={open}
      defaultOpen={defaultOpen}
      onOpenChange={onOpenChange}
    >
      <ol className="ag-source-list">
        {sources.map((source, index) => {
          const text = source.title || source.label || source.url;
          return (
            <li key={source.id || source.sourceId || index}>
              <span className="ag-citation-index">{index + 1}</span>
              {source.url ? (
                <a href={source.url} target="_blank" rel="noreferrer noopener">
                  {text}
                  <Icon name="external-link" size={12} />
                </a>
              ) : (
                <span>{text}</span>
              )}
            </li>
          );
        })}
      </ol>
      {failures.map((failure) => (
        <p key={failure} className="ag-error">
          <Icon name="circle-alert" size={14} />
          {failure}
        </p>
      ))}
    </Disclosure>
  );
}

export function InlineCitation({ index = 1, title, excerpt, url }) {
  const id = useId();
  return (
    <span className="ag-citation">
      <button type="button" className="ag-citation-index" aria-describedby={id} aria-label={`Fuente ${index}: ${title || ""}`}>
        {index}
      </button>
      <span className="ag-citation-card" role="tooltip" id={id}>
        <strong>{title}</strong>
        {excerpt ? <span className="ag-hint">{excerpt}</span> : null}
        {url ? <span className="ag-citation-url">{url.replace(/^https?:\/\//, "")}</span> : null}
      </span>
    </span>
  );
}

/* ---------- ChainOfThought ---------- */

const stepIcon = { complete: "circle-check", active: "circle-dot", pending: "circle", error: "circle-alert" };

export function ChainOfThought({ title = "Pasos del agente", steps = [], open, defaultOpen = true, onOpenChange, className }) {
  const done = steps.filter((step) => step.status === "complete").length;
  return (
    <Disclosure
      className={cx("ag-chain", className)}
      label={title}
      meta={<span className="ag-hint">{done} de {steps.length}</span>}
      open={open}
      defaultOpen={defaultOpen}
      onOpenChange={onOpenChange}
    >
      <ol className="ag-steps">
        {steps.map((step, index) => (
          <li key={index} className={`ag-step ag-step-${step.status || "pending"}`}>
            <Icon name={step.icon || stepIcon[step.status] || "circle"} />
            <div>
              <p className="ag-step-label">{step.status === "active" ? <Shimmer>{step.label}</Shimmer> : step.label}</p>
              {step.description ? <p className="ag-hint">{step.description}</p> : null}
            </div>
          </li>
        ))}
      </ol>
    </Disclosure>
  );
}

/* ---------- Context: how much of the model's window a chat uses ---------- */

const number = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, " ");

export function Context({ used = 0, max = 1, className }) {
  const ratio = Math.max(0, Math.min(1, used / max));
  const r = 7;
  const c = 2 * Math.PI * r;
  const tone = ratio > 0.9 ? "destructive" : ratio > 0.75 ? "warning" : "primary";
  return (
    <span className={cx("ag-context", className)} role="meter" aria-valuemin={0} aria-valuemax={max} aria-valuenow={used} aria-label="Contexto usado">
      <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
        <circle cx="9" cy="9" r={r} className="ag-context-track" />
        <circle cx="9" cy="9" r={r} className={`ag-context-value ag-stroke-${tone}`} strokeDasharray={`${c * ratio} ${c}`} transform="rotate(-90 9 9)" />
      </svg>
      <span>{Math.round(ratio * 100)} %</span>
      <span className="ag-hint">{number(used)} de {number(max)} tokens</span>
    </span>
  );
}

/* ---------- Artifact: a generated thing with a title bar, e.g. an AppDraft ---------- */

export function Artifact({ title, description, badge, actions, footer, onClose, className, children }) {
  return (
    <section className={cx("ag-artifact", className)}>
      <header className="ag-artifact-header">
        <div className="ag-artifact-heading">
          <h2 className="ag-artifact-title">{title}</h2>
          {badge}
          {description ? <p className="ag-hint">{description}</p> : null}
        </div>
        <div className="ag-artifact-actions">
          {actions}
          {onClose ? (
            <Button variant="ghost" size="icon" aria-label="Cerrar" onClick={onClose}>
              <Icon name="x" />
            </Button>
          ) : null}
        </div>
      </header>
      <div className="ag-artifact-body">{children}</div>
      {footer ? <footer className="ag-artifact-footer">{footer}</footer> : null}
    </section>
  );
}

/* ---------- PromptInput ---------- */

export function PromptInput({
  value,
  defaultValue = "",
  onChange,
  onSubmit,
  onStop,
  status = "ready",
  label = "Tu mensaje",
  placeholder = "Escribe un mensaje…",
  maxLength = 2000,
  rows = 2,
  notice,
  tools,
  models,
  model,
  onModelChange,
  className,
}) {
  const [text, setText] = useControllable(value, defaultValue, onChange);
  const id = useId();
  const busy = status === "submitted" || status === "streaming";
  const empty = !text.trim();
  const submit = (event) => {
    event.preventDefault();
    if (busy || empty) return;
    if (onSubmit) onSubmit(text);
    if (value === undefined) setText("");
  };
  return (
    <form className={cx("ag-prompt", className)} onSubmit={submit}>
      <label className="ag-sr" htmlFor={id}>
        {label}
      </label>
      <textarea
        id={id}
        className="ag-prompt-text"
        value={text}
        rows={rows}
        maxLength={maxLength}
        placeholder={placeholder}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }
        }}
      />
      <div className="ag-prompt-bar">
        <div className="ag-prompt-tools">
          {tools}
          {models ? <Select variant="ghost" aria-label="Modelo" options={models} value={model} onValueChange={onModelChange} /> : null}
        </div>
        <output className="ag-prompt-notice">{notice || (status === "error" ? "No se pudo generar la respuesta." : busy ? "Generando respuesta…" : "")}</output>
        {busy ? (
          <button type="button" className="ag-prompt-send" aria-label="Detener" title="Detener" onClick={onStop}>
            <Icon name="square" size={12} fill="currentColor" />
          </button>
        ) : (
          <button type="submit" className="ag-prompt-send" aria-label="Enviar" title="Enviar" aria-disabled={empty || undefined}>
            <Icon name="arrow-up" size={16} strokeWidth="2.2" />
          </button>
        )}
      </div>
    </form>
  );
}

/* ---------- MessageParts: an AI SDK UIMessage, part by part ---------- */

export function MessageParts({ message, status, renderTool, renderData, onApprove, onDeny }) {
  const parts = (message && message.parts) || [];
  const sources = parts.filter((part) => part.type === "source-url" || part.type === "source-document");
  const last = parts.length - 1;
  return (
    <>
      {parts.map((part, index) => {
        const key = part.toolCallId || `${part.type}-${index}`;
        if (part.type === "text") {
          if (message.role === "user") return <MessageContent key={key} className="ag-plain">{part.text}</MessageContent>;
          return (
            <MessageContent key={key}>
              <Response>{part.text}</Response>
            </MessageContent>
          );
        }
        if (part.type === "reasoning")
          return (
            <Reasoning key={key} isStreaming={part.state === "streaming" || (status === "streaming" && index === last)}>
              {part.text}
            </Reasoning>
          );
        if (part.type === "dynamic-tool" || part.type.indexOf("tool-") === 0) {
          const custom = renderTool && renderTool(part);
          if (custom !== undefined && custom !== null) return <React.Fragment key={key}>{custom}</React.Fragment>;
          if (part.type === "tool-displayUi") {
            if (part.state !== "output-available" && part.state !== "output-error") return null;
            return <UiSurface key={key} surface={part.state === "output-available" ? part.output : null} />;
          }
          if (part.state === "approval-requested")
            return (
              <Confirmation
                key={key}
                title={`Aprobar ${part.toolName || part.type.replace(/^tool-/, "")}`}
                description="El agente quiere ejecutar esta acción. No se hará nada hasta que respondas."
                details={Object.entries(part.input || {}).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)])}
                onApprove={() => onApprove && onApprove(part)}
                onDeny={() => onDeny && onDeny(part)}
              />
            );
          return <Tool key={key} part={part} />;
        }
        if (part.type.indexOf("data-") === 0) {
          if (renderData) return <React.Fragment key={key}>{renderData(part)}</React.Fragment>;
          if (part.type === "data-sources" && part.data)
            return <Sources key={key} sources={part.data.references || []} failures={part.data.failures || []} />;
          return null;
        }
        return null;
      })}
      {sources.length ? <Sources sources={sources} /> : null}
    </>
  );
}
