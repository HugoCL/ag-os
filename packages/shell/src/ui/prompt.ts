/** `useChat`'s `status`. `submitted` and `streaming` both mean a reply is on its way. */
export type ChatStatus = "submitted" | "streaming" | "ready" | "error";

export const isBusy = (status: ChatStatus) => status === "submitted" || status === "streaming";

export type PromptKey = { key: string; shiftKey: boolean; isComposing: boolean; keyCode: number };

/**
 * Enter sends and Shift+Enter breaks the line. An Enter that confirms an IME composition does neither: Chromium
 * reports it with `isComposing`, Safari only with keyCode 229.
 */
export const sendsOnKey = ({ key, shiftKey, isComposing, keyCode }: PromptKey) =>
  key === "Enter" && !shiftKey && !isComposing && keyCode !== 229;

/** The composer's one button: Detener while busy, otherwise Enviar, blocked with nothing to send. */
export function sendButton(status: ChatStatus, text: string, disabled: boolean) {
  if (isBusy(status)) return { action: "stop", label: "Detener", blocked: false } as const;
  return { action: "submit", label: "Enviar", blocked: disabled || !text.trim() } as const;
}

/** The prompt a submit sends, or nothing while busy, blocked or empty. */
export function promptToSend(status: ChatStatus, text: string, disabled: boolean): string | undefined {
  const button = sendButton(status, text, disabled);
  return button.action === "submit" && !button.blocked ? text.trim() : undefined;
}
