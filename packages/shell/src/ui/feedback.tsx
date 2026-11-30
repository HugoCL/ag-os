import type { ReactNode } from "react";
import { Icon } from "./icon";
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

export type LoaderProps = { size?: number; label?: string; className?: string };

/** A spinner for work the system is doing. The label is for assistive tech; show the words beside it if needed. */
export function Loader({ size = 16, label = "Cargando…", className }: LoaderProps) {
  return (
    <span className={cx("ag-loader", className)} role="status">
      <Icon name="loader-circle" size={size} className="ag-spin" />
      <span className="ag-sr">{label}</span>
    </span>
  );
}

export type ShimmerProps = {
  children?: ReactNode;
  /** A live region by default. Pass false where another line already announces the same state. */
  live?: boolean;
  className?: string;
};

/** Text that glints while the model writes. */
export function Shimmer({ children = "Generando respuesta…", live = true, className }: ShimmerProps) {
  return (
    <span className={cx("ag-shimmer", className)} role={live ? "status" : undefined}>
      {children}
    </span>
  );
}
