import type { HTMLAttributes, ReactNode, Ref } from "react";
import { Icon } from "./icon";
import { cx } from "./state.ts";

export type ConversationProps = {
  ref?: Ref<HTMLElement>;
  label?: string;
  className?: string;
  children: ReactNode;
};

/**
 * The transcript of a Chat, turns `space-6` apart. In the Shell the page scrolls, not this box, so the host follows
 * the stream on the document and the composer stays sticky below.
 */
export function Conversation({ ref, label = "Conversación", className, children }: ConversationProps) {
  return (
    <section ref={ref} className={cx("ag-conversation", className)} aria-label={label}>
      <div className="ag-transcript">{children}</div>
    </section>
  );
}

const emptyTitle = (
  <>
    ¿En qué puedo <em>ayudarte?</em>
  </>
);

export type ConversationEmptyStateProps = Omit<HTMLAttributes<HTMLElement>, "title"> & {
  /** `null` leaves the label out, for a title that already says where the person is. */
  eyebrow?: ReactNode;
  /** Two tones: wrap the last word in `<em>` and it turns ink. */
  title?: ReactNode;
  description?: ReactNode;
  /** Makes the question a focus target, for a host that moves focus to a new chat. */
  titleId?: string;
};

export function ConversationEmptyState({
  eyebrow = "Nuevo chat",
  title = emptyTitle,
  description,
  titleId,
  className,
  children,
  ...props
}: ConversationEmptyStateProps) {
  return (
    <section className={cx("ag-empty", className)} aria-labelledby={titleId} {...props}>
      {eyebrow === null ? null : <p className="ag-label">{eyebrow}</p>}
      <h2 className="ag-empty-title" id={titleId} tabIndex={titleId ? -1 : undefined}>
        {title}
      </h2>
      {description ? <p className="ag-muted">{description}</p> : null}
      {children}
    </section>
  );
}

export type SuggestionsProps = {
  items: readonly string[];
  onSelect?: (item: string) => void;
  label?: string;
  className?: string;
};

/** Starter prompts as ruled rows. Only in the empty state. */
export function Suggestions({ items, onSelect, label = "Sugerencias", className }: SuggestionsProps) {
  return (
    <fieldset className={cx("ag-suggestions", className)} aria-label={label}>
      {items.map((item) => (
        <button key={item} type="button" className="ag-suggestion" onClick={() => onSelect?.(item)}>
          <span>{item}</span>
          <Icon name="arrow-up-right" size={14} />
        </button>
      ))}
    </fieldset>
  );
}
