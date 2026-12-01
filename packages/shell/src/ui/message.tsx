import { getToolName, isToolUIPart, type UIMessage } from "ai";
import { Fragment, type HTMLAttributes, type ReactNode } from "react";
import { Badge, type Tone } from "./badge";
import { Button, type ButtonProps } from "./button";
import { Avatar } from "./card";
import { Icon, type IconName } from "./icon";
import { Response } from "./response";
import { cx } from "./state.ts";
import { Reasoning, Tool } from "./trace";

/** The kernel's state of a Turn, not the AI SDK's `status`. */
export type TurnState = "streaming" | "completed" | "cancelled" | "failed" | "interrupted";

const turnStates: Record<TurnState, { label: string; tone: Tone }> = {
  streaming: { label: "En curso", tone: "primary" },
  cancelled: { label: "Detenida", tone: "neutral" },
  failed: { label: "Error", tone: "destructive" },
  interrupted: { label: "Interrumpida", tone: "warning" },
  completed: { label: "Completada", tone: "success" },
};

/** A dot and the word; the dot pulses while the turn streams. */
export function TurnBadge({ state, className }: { state: TurnState; className?: string }) {
  const { label, tone } = turnStates[state];
  return (
    <Badge tone={tone} className={cx(state === "streaming" && "ag-status-live", className)}>
      {label}
    </Badge>
  );
}

export type MessageProps = HTMLAttributes<HTMLElement> & {
  from: UIMessage["role"];
  /** Who speaks, in the system voice. Defaults to "Tú" or "Asistente". */
  name?: string | undefined;
  state?: TurnState | undefined;
  avatar?: boolean;
};

/**
 * One side of a Turn. The person's message is a bubble on the right whose label only assistive tech reads; the
 * assistant speaks at full width under its avatar and label.
 */
export function Message({
  from,
  name,
  state,
  avatar = from === "assistant",
  className,
  children,
  ...props
}: MessageProps) {
  const who = name ?? (from === "user" ? "Tú" : "Asistente");
  return (
    <article
      className={cx("ag-message", from === "user" ? "ag-message-user" : "ag-message-assistant", className)}
      {...props}
    >
      <header className="ag-message-header">
        {avatar ? (
          <span className="ag-message-avatar" aria-hidden="true">
            <Avatar kind={from === "user" ? "user" : "agent"} name={who} size={20} />
          </span>
        ) : null}
        <p className="ag-label">{who}</p>
        {state && state !== "completed" ? <TurnBadge state={state} /> : null}
      </header>
      {children}
    </article>
  );
}

export function MessageContent({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cx("ag-message-content", className)} {...props} />;
}

type Part<M extends UIMessage> = M["parts"][number];

export type MessagePartsProps<M extends UIMessage> = {
  message: M;
  /** Replaces a tool part's default `Tool` line. Return null to keep it. */
  renderTool?: (part: Part<M>) => ReactNode;
  renderData?: (part: Part<M>) => ReactNode;
};

/**
 * A `UIMessage` part by part: its text first, then the trace (reasoning, tool and data parts), in arrival order. The
 * stream sends sources before the text and a reloaded chat lists them after it, so arrival order would move them. Only
 * the assistant's text goes through `Response`; anyone else's stays plain. A `displayUi` part draws nothing unless
 * `renderTool` draws it.
 */
export function MessageParts<M extends UIMessage>({ message, renderTool, renderData }: MessagePartsProps<M>) {
  const parts = message.parts.map((part, index) => ({ part, index }));
  const text = parts.filter(({ part }) => part.type === "text");
  return [...text, ...parts.filter(({ part }) => part.type !== "text")].map(({ part, index }) => {
    const key = "toolCallId" in part ? part.toolCallId : `${part.type}-${index}`;
    if (part.type === "text") {
      if (!part.text) return null;
      return message.role === "assistant" ? (
        <MessageContent key={key}>
          <Response>{part.text}</Response>
        </MessageContent>
      ) : (
        <MessageContent key={key} className="ag-plain">
          {part.text}
        </MessageContent>
      );
    }
    if (part.type === "reasoning") {
      const streaming = part.state === "streaming";
      if (!part.text && !streaming) return null;
      return (
        <Reasoning key={key} isStreaming={streaming}>
          {part.text}
        </Reasoning>
      );
    }
    if (isToolUIPart(part)) {
      const custom = renderTool?.(part);
      if (custom != null) return <Fragment key={key}>{custom}</Fragment>;
      return getToolName(part) === "displayUi" ? null : <Tool key={key} part={part} />;
    }
    if (part.type.startsWith("data-")) return <Fragment key={key}>{renderData?.(part)}</Fragment>;
    return null;
  });
}

export function Actions({
  label = "Acciones del mensaje",
  className,
  children,
}: {
  label?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <fieldset className={cx("ag-actions", className)} aria-label={label}>
      {children}
    </fieldset>
  );
}

export type ActionProps = Omit<ButtonProps, "icon" | "children"> & {
  icon: IconName;
  /** The accessible name and the tooltip. */
  label: string;
  pressed?: boolean;
};

export function Action({ icon, label, pressed, className, ...props }: ActionProps) {
  return (
    <Button
      variant="ghost"
      size="icon"
      className={cx("ag-action", className)}
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      {...props}
    >
      <Icon name={icon} />
    </Button>
  );
}
