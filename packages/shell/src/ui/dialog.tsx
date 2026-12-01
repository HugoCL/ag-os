import { type ReactNode, useEffect, useId, useRef } from "react";
import { Button } from "./button";
import { Icon } from "./icon";
import { cx } from "./state.ts";

type DialogContent = {
  title: ReactNode;
  description?: ReactNode;
  footer?: ReactNode;
  /** `sm` for settings, `md` for sources, `lg` for sharing. */
  size?: "sm" | "md" | "lg";
  /** False while the dialog's work must finish first: Escape and Cerrar do nothing. */
  dismissible?: boolean;
  className?: string;
  children?: ReactNode;
};

/**
 * A modal is controlled: `onOpenChange(false)` fires once for each dismissal by the person (Cerrar, Escape),
 * never for a close the parent starts by setting `open`.
 */
export type DialogProps = DialogContent &
  (
    | { inline?: false | undefined; open: boolean; onOpenChange: (open: boolean) => void }
    | {
        /** Documentation only: render in the flow instead of as a modal. */
        inline: true;
        open?: never;
        onOpenChange?: (open: boolean) => void;
      }
  );

/** A modal on the native <dialog>: the browser traps focus and Escape closes it. */
export function Dialog(props: DialogProps) {
  const { title, description, footer, size = "md", dismissible = true, className, children } = props;
  const ref = useRef<HTMLDialogElement>(null);
  // The close event arrives a task after close(), so a close the parent asked for is marked to be swallowed.
  const closingFromProp = useRef(false);
  const id = useId();
  const open = !props.inline && props.open;
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    if (open && !node.open) node.showModal();
    if (!open && node.open) {
      closingFromProp.current = true;
      node.close();
    }
  }, [open]);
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
        <Button
          variant="ghost"
          size="icon"
          aria-label="Cerrar"
          aria-disabled={!dismissible || undefined}
          onClick={() => (props.inline ? props.onOpenChange?.(false) : ref.current?.close())}
        >
          <Icon name="x" />
        </Button>
      </header>
      {children ? <div className="ag-dialog-body">{children}</div> : null}
      {footer ? <footer className="ag-dialog-footer">{footer}</footer> : null}
    </>
  );
  const shared = {
    className: cx("ag-dialog", `ag-dialog-${size}`, props.inline && "ag-dialog-inline", className),
    "aria-labelledby": `${id}-title`,
    "aria-describedby": description ? `${id}-description` : undefined,
  };
  if (props.inline) {
    return (
      <div role="dialog" {...shared}>
        {body}
      </div>
    );
  }
  const { onOpenChange } = props;
  return (
    <dialog
      ref={ref}
      {...shared}
      onCancel={(event) => {
        if (!dismissible) event.preventDefault();
      }}
      onClose={() => {
        if (closingFromProp.current) closingFromProp.current = false;
        else onOpenChange(false);
      }}
    >
      {body}
    </dialog>
  );
}
