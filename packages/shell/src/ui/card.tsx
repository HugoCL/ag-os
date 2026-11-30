import type { HTMLAttributes, ReactNode } from "react";
import { Icon, type IconName } from "./icon";
import { cx } from "./state.ts";

export type CardProps = Omit<HTMLAttributes<HTMLElement>, "title"> & {
  title?: ReactNode;
  description?: ReactNode;
  /** A node at the right of the header, such as a Badge. */
  action?: ReactNode;
  footer?: ReactNode;
};

export function Card({ title, description, action, footer, className, children, ...props }: CardProps) {
  return (
    <section className={cx("ag-card", className)} {...props}>
      {title || action ? (
        <header className="ag-card-header">
          <div className="ag-card-heading">
            {title ? <h3 className="ag-card-title">{title}</h3> : null}
            {description ? <p className="ag-hint">{description}</p> : null}
          </div>
          {action}
        </header>
      ) : null}
      {children ? <div className="ag-card-body">{children}</div> : null}
      {footer ? <footer className="ag-card-footer">{footer}</footer> : null}
    </section>
  );
}

type AlertTone = "primary" | "success" | "warning" | "destructive";
const alertIcon: Record<AlertTone, IconName> = {
  primary: "info",
  success: "circle-check",
  warning: "triangle-alert",
  destructive: "circle-alert",
};

export type AlertProps = Omit<HTMLAttributes<HTMLDivElement>, "title"> & {
  tone?: AlertTone;
  title?: ReactNode;
  action?: ReactNode;
};

export function Alert({ tone = "primary", title, action, className, children, ...props }: AlertProps) {
  return (
    <div
      className={cx("ag-alert", `ag-alert-${tone}`, className)}
      role={tone === "destructive" ? "alert" : "status"}
      {...props}
    >
      <span className="ag-alert-icon">
        <Icon name={alertIcon[tone]} size={16} />
      </span>
      <div className="ag-alert-body">
        {title ? <p className="ag-alert-title">{title}</p> : null}
        {children ? <div className="ag-alert-text">{children}</div> : null}
      </div>
      {action}
    </div>
  );
}

export type AvatarProps = {
  name?: string | undefined;
  src?: string | undefined;
  kind?: "user" | "agent";
  size?: number;
  className?: string;
};

/** A person is a circle; an agent is a rounded square with the ag-os spark. */
export function Avatar({ name = "", src, kind = "user", size = 32, className }: AvatarProps) {
  const initials = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => word.charAt(0).toUpperCase())
    .join("");
  return (
    <span
      className={cx("ag-avatar", `ag-avatar-${kind}`, className)}
      style={{ width: size, height: size, fontSize: size * 0.4 }}
      role="img"
      aria-label={name || (kind === "agent" ? "Asistente" : "Usuario")}
    >
      {src ? (
        <img src={src} alt="" />
      ) : kind === "agent" ? (
        <svg width={size * 0.56} height={size * 0.56} viewBox="4 4 24 24" aria-hidden="true">
          <path fill="currentColor" d="M16 5c1 6 4 10 11 11-7 1-10 5-11 11-1-6-4-10-11-11 7-1 10-5 11-11z" />
        </svg>
      ) : (
        initials || <Icon name="user" size={size * 0.5} />
      )}
    </span>
  );
}
