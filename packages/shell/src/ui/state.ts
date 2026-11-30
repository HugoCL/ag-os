import { useEffect, useRef, useState } from "react";

export const cx = (...parts: Array<string | false | null | undefined>) => parts.filter(Boolean).join(" ");

/** Controlled when `value` is set, uncontrolled otherwise. `onChange` fires either way. */
export function useControllable<T>(value: T | undefined, fallback: T, onChange?: (next: T) => void) {
  const [inner, setInner] = useState(fallback);
  const current = value === undefined ? inner : value;
  const set = (next: T) => {
    if (value === undefined) setInner(next);
    onChange?.(next);
  };
  return [current, set] as const;
}

/** Copies text and reports `copied` for a moment. A clipboard the browser refuses leaves it false. */
export function useCopy(duration = 1600) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      return;
    }
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), duration);
  };
  return [copied, copy] as const;
}
