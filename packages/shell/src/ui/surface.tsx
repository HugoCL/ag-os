import type { ReactNode } from "react";
import { cx } from "./state.ts";

/** Catalog version 1. Validate a model's payload with `uiSurfaceSchema` before it gets here. */
export type UiBlock =
  | { kind: "summary"; title: string; text: string }
  | { kind: "checklist"; title: string; items: readonly string[] };

/** A running app's checklist rows. The app's storage owns this state; a model never sets it. */
export type ChecklistState = {
  checked: readonly boolean[];
  onToggle: (index: number, next: boolean) => void;
  /** Ignores toggles while an earlier one is saving, and keeps focus on the row. */
  disabled?: boolean | undefined;
};

function Block({
  kind,
  title,
  className,
  children,
}: {
  kind: UiBlock["kind"];
  title: string;
  className?: string | undefined;
  children: ReactNode;
}) {
  return (
    <section className={cx("ag-block", `ag-block-${kind}`, className)}>
      <h3 className="ag-block-title">{title}</h3>
      {children}
    </section>
  );
}

export type SummaryBlockProps = { title: string; text: string; className?: string | undefined };

export function SummaryBlock({ title, text, className }: SummaryBlockProps) {
  return (
    <Block kind="summary" title={title} className={className}>
      <p className="ag-block-text">{text}</p>
    </Block>
  );
}

export type ChecklistBlockProps = { title: string; items: readonly string[]; className?: string | undefined } & (
  | { checked?: undefined; onToggle?: undefined; disabled?: undefined }
  | ChecklistState
);

/** Read-only rows show an empty box; with `checked` and `onToggle` the rows are checkboxes. */
export function ChecklistBlock({ title, items, checked, onToggle, disabled, className }: ChecklistBlockProps) {
  return (
    <Block kind="checklist" title={title} className={className}>
      <ul className={cx("ag-checklist", checked && "ag-checklist-live")}>
        {items.map((item, index) => (
          // Rows never reorder: a running app only appends.
          // biome-ignore lint/suspicious/noArrayIndexKey: the same text may appear twice.
          <li key={index}>
            {checked ? (
              <label className="ag-choice">
                <input
                  type="checkbox"
                  className="ag-check"
                  checked={checked[index] ?? false}
                  aria-disabled={disabled || undefined}
                  onChange={(event) => {
                    if (!disabled) onToggle(index, event.target.checked);
                  }}
                />
                <span className={checked[index] ? "ag-done" : undefined}>{item}</span>
              </label>
            ) : (
              item
            )}
          </li>
        ))}
      </ul>
    </Block>
  );
}

const kinds = new Set<string>(["summary", "checklist"]);

export type UiSurfaceProps = {
  surface: { version: number; blocks: readonly UiBlock[] } | null | undefined;
  /** Makes every checklist live. Only a running app passes it. */
  checklist?: ChecklistState | undefined;
  className?: string | undefined;
};

/**
 * The one renderer for a generated view, a draft preview and a running app. Text is drawn as text: no markup, styles,
 * URLs or actions reach the page. A missing surface or an unknown kind refuses the whole view.
 */
export function UiSurface({ surface, checklist, className }: UiSurfaceProps) {
  const blocks = surface?.blocks;
  if (!Array.isArray(blocks) || blocks.some((block) => !kinds.has(block.kind))) {
    return (
      <p className="ag-muted" role="status">
        No se pudo mostrar la vista generada.
      </p>
    );
  }
  return (
    <div className={cx("ag-surface", className)}>
      {blocks.map((block, index) =>
        block.kind === "summary" ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: a surface is drawn whole; blocks never move.
          <SummaryBlock key={index} title={block.title} text={block.text} />
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: a surface is drawn whole; blocks never move.
          <ChecklistBlock key={index} title={block.title} items={block.items} {...checklist} />
        ),
      )}
    </div>
  );
}
