import { type ReactNode, useId } from "react";
import { cx } from "./state.ts";

export type ArtifactProps = {
  title: ReactNode;
  /** The trust boundary, read with the title: "Solo lectura. No se ha creado ninguna app." */
  description?: ReactNode;
  badge?: ReactNode;
  /** Buttons for the title bar. */
  actions?: ReactNode;
  /** The decision, such as Crear app and Cancelar borrador. */
  footer?: ReactNode;
  /** Makes the title a focus target, for a host that moves focus to the panel when it opens. */
  titleId?: string | undefined;
  className?: string | undefined;
  children?: ReactNode;
};

/** A generated thing with its own title bar, beside or inside the chat: the Shell's draft panel. */
export function Artifact({ title, description, badge, actions, footer, titleId, className, children }: ArtifactProps) {
  const id = useId();
  const heading = titleId ?? `${id}-title`;
  return (
    <section
      className={cx("ag-artifact", className)}
      aria-labelledby={heading}
      aria-describedby={description ? `${id}-description` : undefined}
    >
      <header className="ag-artifact-header">
        <div className="ag-artifact-heading">
          <h2 className="ag-artifact-title" id={heading} tabIndex={titleId ? -1 : undefined}>
            {title}
          </h2>
          {badge}
          {description ? (
            <p className="ag-hint" id={`${id}-description`}>
              {description}
            </p>
          ) : null}
        </div>
        {actions ? <div className="ag-artifact-actions">{actions}</div> : null}
      </header>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: the body scrolls beside the chat, and Safari does not focus a scroll container on its own. */}
      <div className="ag-artifact-body" tabIndex={0}>
        {children}
      </div>
      {footer ? <footer className="ag-artifact-footer">{footer}</footer> : null}
    </section>
  );
}
