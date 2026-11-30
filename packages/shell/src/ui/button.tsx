import type { ButtonHTMLAttributes, Ref } from "react";
import { Icon, type IconName } from "./icon";
import { cx } from "./state.ts";

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  ref?: Ref<HTMLButtonElement>;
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
  onClick,
  ...props
}: ButtonProps) {
  // aria-disabled keeps the button focusable and announced, so the browser still activates it: block that here.
  const blocked = props["aria-disabled"] === true || props["aria-disabled"] === "true";
  return (
    <button
      type={type}
      className={cx("ag-btn", `ag-btn-${variant}`, `ag-btn-${size}`, className)}
      aria-busy={loading || undefined}
      {...props}
      onClick={(event) => {
        if (blocked) event.preventDefault();
        else onClick?.(event);
      }}
    >
      {loading ? <Icon name="loader-circle" className="ag-spin" /> : icon ? <Icon name={icon} /> : null}
      {children}
    </button>
  );
}
