import { type ReactNode, useEffect, useId, useRef } from "react";
import { Button } from "./button";
import { Icon } from "./icon";
import { cx } from "./state.ts";
import { syncModal } from "./wiring.ts";

export type DialogProps = {
  open?: boolean | undefined;
  onOpenChange?: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  footer?: ReactNode;
  /** `sm` for settings, `md` for sources, `lg` for sharing. */
  size?: "sm" | "md" | "lg";
  /** Documentation only: render in the flow instead of as a modal. */
  inline?: boolean;
  className?: string;
  children?: ReactNode;
};

/** A modal on the native <dialog>: the browser traps focus and Escape closes it. */
export function Dialog({
  open = false,
  onOpenChange,
  title,
  description,
  footer,
  size = "md",
  inline = false,
  className,
  children,
}: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    if (ref.current && !inline) syncModal(ref.current, open);
  }, [open, inline]);
  const body = (
    <>
      <header className="ag-dialog-header">
        <div>
          <h2 className="ag-dialog-title" id={`${id}-title`}>
            {title}
          </h2>
          {description ? (
            <p className="ag-hint" id={`${id}-description`}>
              {description}
            </p>
          ) : null}
        </div>
        <Button variant="ghost" size="icon" aria-label="Cerrar" onClick={() => onOpenChange?.(false)}>
          <Icon name="x" />
        </Button>
      </header>
      {children ? <div className="ag-dialog-body">{children}</div> : null}
      {footer ? <footer className="ag-dialog-footer">{footer}</footer> : null}
    </>
  );
  const shared = {
    className: cx("ag-dialog", `ag-dialog-${size}`, inline && "ag-dialog-inline", className),
    "aria-labelledby": `${id}-title`,
    "aria-describedby": description ? `${id}-description` : undefined,
  };
  if (inline) {
    return (
      <div role="dialog" {...shared}>
        {body}
      </div>
    );
  }
  return (
    <dialog ref={ref} {...shared} onClose={() => onOpenChange?.(false)}>
      {body}
    </dialog>
  );
}
