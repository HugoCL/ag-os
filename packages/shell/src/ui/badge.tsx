import type { HTMLAttributes, ReactNode } from "react";
import { Icon, type IconName } from "./icon";
import { cx } from "./state.ts";

export type Tone = "neutral" | "primary" | "success" | "warning" | "destructive";

export type BadgeProps = HTMLAttributes<HTMLSpanElement> & {
  /** `signal` is the one filled badge. The others show a dot, or the icon you pass. */
  tone?: Tone | "signal";
  icon?: IconName | undefined;
};

export function Badge({ tone = "neutral", icon, className, children, ...props }: BadgeProps) {
  const dot = !icon && tone !== "neutral" && tone !== "signal";
  return (
    <span className={cx("ag-badge", `ag-badge-${tone}`, className)} {...props}>
      {icon ? <Icon name={icon} size={12} /> : dot ? <span className="ag-dot" /> : null}
      {children}
    </span>
  );
}

export type StatusProps = {
  tone?: Tone;
  /** Pulses the dot while the thing is still happening. */
  live?: boolean;
  className?: string;
  children: ReactNode;
};

/** A dot and a word, with no box: the quiet way to state where something stands. */
export function Status({ tone = "neutral", live = false, className, children }: StatusProps) {
  return (
    <span className={cx("ag-status", `ag-status-${tone}`, live && "ag-status-live", className)}>
      <span className="ag-dot" />
      {children}
    </span>
  );
}
