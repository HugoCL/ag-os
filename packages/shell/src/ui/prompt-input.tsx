import { type FormEvent, type ReactNode, type Ref, useId, useRef } from "react";
import { Button } from "./button";
import { Icon } from "./icon";
import { type ChatStatus, promptToSend, sendButton, sendsOnKey } from "./prompt.ts";
import { cx, useControllable } from "./state.ts";

export type PromptInputProps = {
  ref?: Ref<HTMLFormElement>;
  /** Controlled with `onChange`, uncontrolled without. */
  value?: string | undefined;
  defaultValue?: string;
  onChange?: (value: string) => void;
  onSubmit: (text: string) => void;
  onStop?: () => void;
  /** Shows Reintentar beside the notice. */
  onRetry?: (() => void) | undefined;
  /** `useChat`'s `status`. */
  status: ChatStatus;
  /** Nothing can be sent, for example because the agent is off. Send stays reachable and says so. */
  disabled?: boolean;
  label?: string;
  placeholder?: string;
  maxLength?: number;
  rows?: number;
  /** The one live line, such as "Respuesta detenida.". */
  notice?: ReactNode;
  /** Controls at the start of the bar, such as the source picker. */
  tools?: ReactNode;
  className?: string;
};

/** The composer, the one element that always floats. Send becomes Detener while busy, on the same button. */
export function PromptInput({
  ref,
  value,
  defaultValue = "",
  onChange,
  onSubmit,
  onStop,
  onRetry,
  status,
  disabled = false,
  label = "Tu mensaje",
  placeholder = "Escribe un mensaje…",
  maxLength = 2000,
  rows = 2,
  notice,
  tools,
  className,
}: PromptInputProps) {
  const [text, setText] = useControllable(value, defaultValue, onChange);
  const id = useId();
  const send = useRef<HTMLButtonElement>(null);
  const button = sendButton(status, text, disabled);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const prompt = promptToSend(status, text, disabled);
    if (prompt === undefined) return;
    onSubmit(prompt);
    if (value === undefined) setText("");
  }

  return (
    <form ref={ref} className={cx("ag-prompt", className)} onSubmit={submit}>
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
          const { key, shiftKey, nativeEvent } = event;
          if (sendsOnKey({ key, shiftKey, isComposing: nativeEvent.isComposing, keyCode: nativeEvent.keyCode })) {
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }
        }}
      />
      <div className="ag-prompt-bar">
        {tools ? <div className="ag-prompt-tools">{tools}</div> : null}
        <output className="ag-prompt-notice">{notice}</output>
        {onRetry ? (
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              onRetry();
              // Reintentar leaves once the retry is busy; keep focus on the button that now says Detener.
              send.current?.focus();
            }}
          >
            Reintentar
          </Button>
        ) : null}
        <button
          ref={send}
          type={button.action === "stop" ? "button" : "submit"}
          className="ag-prompt-send"
          aria-label={button.label}
          title={button.label}
          aria-disabled={button.blocked || undefined}
          onClick={(event) => {
            if (button.action === "stop") onStop?.();
            else if (button.blocked) event.preventDefault();
          }}
        >
          {button.action === "stop" ? (
            <Icon name="square" size={12} fill="currentColor" />
          ) : (
            <Icon name="arrow-up" size={16} strokeWidth="2.2" />
          )}
        </button>
      </div>
    </form>
  );
}
