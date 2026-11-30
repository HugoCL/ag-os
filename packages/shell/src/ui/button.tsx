import type { ButtonHTMLAttributes } from "react";
import { Icon, type IconName } from "./icon";
import { cx } from "./state.ts";

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "default" | "secondary" | "outline" | "ghost" | "destructive" | "link";
  size?: "sm" | "md" | "lg" | "icon";
  /** Leading Lucide icon. */
  icon?: IconName | undefined;
  loading?: boolean;
};

export function Button({
  variant = "default",
  size = "md",
  icon,
  loading = false,
  className,
  children,
  type = "button",
  ...props
}: ButtonProps) {
  return (
    <button
      type={type}
      className={cx("ag-btn", `ag-btn-${variant}`, `ag-btn-${size}`, className)}
      aria-busy={loading || undefined}
      {...props}
    >
      {loading ? <Icon name="loader-circle" className="ag-spin" /> : icon ? <Icon name={icon} /> : null}
      {children}
    </button>
  );
}
