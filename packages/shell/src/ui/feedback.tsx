import type { ReactNode } from "react";
import { cx } from "./state.ts";

export type ProgressProps = {
  value: number;
  max?: number;
  label?: string | undefined;
  tone?: "primary" | "signal" | "success" | "warning" | "destructive";
  className?: string;
};

/** How far along a known amount of work is. */
export function Progress({ value, max = 100, label, tone = "primary", className }: ProgressProps) {
  const percent = Math.max(0, Math.min(100, (value / max) * 100));
  return (
    <div className={cx("ag-progress", className)}>
      {label ? (
        <div className="ag-progress-label">
          <span>{label}</span>
          <span className="ag-hint">{Math.round(percent)} %</span>
        </div>
      ) : null}
      <div
        className="ag-progress-track"
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuenow={value}
      >
        <div className={cx("ag-progress-bar", `ag-fill-${tone}`)} style={{ width: `${percent}%` }} />
      </div>
    </div>
  );
}

export type SkeletonProps = {
  width?: string | number;
  height?: string | number;
  radius?: string | number;
  className?: string;
};

/** The shape of content on its way. Hidden from assistive tech; pair it with a visible status line. */
export function Skeleton({ width = "100%", height = "1em", radius, className }: SkeletonProps) {
  return (
    <span
      className={cx("ag-skeleton", className)}
      style={{ width, height, ...(radius === undefined ? {} : { borderRadius: radius }) }}
      aria-hidden="true"
    />
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="ag-kbd">{children}</kbd>;
}
