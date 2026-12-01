import type { ReactNode } from "react";
import { uiSurfaceSchema } from "../../../agent/src/ui-surface.ts";
import { cx } from "./state.ts";

const modelSurfaceSchema = uiSurfaceSchema.brand<"ModelSurface">();

/** A model's `displayUi` payload that passed catalog version 1. Only `parseModelSurface` makes one. */
export type ModelSurface = ReturnType<typeof modelSurfaceSchema.parse>;
export type UiBlock = ModelSurface["blocks"][number];

/** Checks a model's payload against catalog version 1, and returns `undefined` for anything outside it. */
export function parseModelSurface(value: unknown): ModelSurface | undefined {
  const parsed = modelSurfaceSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** The most rows an app checklist draws: a private app's limit. */
export const appChecklistLimit = 100;

/** A draft's or a running app's list. `done` is the app's own state; a model never sets it. */
export type AppChecklist = {
  title: string;
  /** At most `appChecklistLimit` rows. */
  items: readonly { text: string; done?: boolean | undefined }[];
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
  | {
      checked: readonly boolean[];
      onToggle: (index: number, next: boolean) => void;
      /** Ignores toggles while an earlier one is saving, and keeps focus on the row. */
      disabled?: boolean | undefined;
    }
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

export type UiSurfaceProps = { className?: string | undefined } & (
  | { surface: ModelSurface | undefined; checklist?: undefined; onToggle?: undefined; disabled?: undefined }
  | ({ checklist: AppChecklist; surface?: undefined } & (
      | { onToggle?: undefined; disabled?: undefined }
      | {
          /** Makes the rows checkboxes. Only a running app passes it. */
          onToggle: (index: number, next: boolean) => void;
          disabled?: boolean | undefined;
        }
    ))
);

const refusal = (
  <p className="ag-muted" role="status">
    No se pudo mostrar la vista generada.
  </p>
);

/**
 * The one renderer for a generated view, a draft preview and a running app. Text is drawn as text: no markup, styles,
 * URLs or actions reach the page. A missing surface, an unknown kind or an app list over its limit refuses the view.
 */
export function UiSurface(props: UiSurfaceProps) {
  const { className } = props;
  if (props.checklist) {
    const { checklist, onToggle, disabled } = props;
    if (checklist.items.length > appChecklistLimit) return refusal;
    const items = checklist.items.map(({ text }) => text);
    return (
      <div className={cx("ag-surface", className)}>
        {onToggle ? (
          <ChecklistBlock
            title={checklist.title}
            items={items}
            checked={checklist.items.map(({ done }) => done ?? false)}
            onToggle={onToggle}
            disabled={disabled}
          />
        ) : (
          <ChecklistBlock title={checklist.title} items={items} />
        )}
      </div>
    );
  }
  const blocks = props.surface?.blocks;
  if (!Array.isArray(blocks) || blocks.some((block) => !kinds.has(block.kind))) return refusal;
  return (
    <div className={cx("ag-surface", className)}>
      {blocks.map((block, index) =>
        block.kind === "summary" ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: a surface is drawn whole; blocks never move.
          <SummaryBlock key={index} title={block.title} text={block.text} />
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: a surface is drawn whole; blocks never move.
          <ChecklistBlock key={index} title={block.title} items={block.items} />
        ),
      )}
    </div>
  );
}
