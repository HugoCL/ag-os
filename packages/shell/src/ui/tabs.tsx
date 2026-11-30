import { type KeyboardEvent, type ReactNode, useId, useRef } from "react";
import { Icon, type IconName } from "./icon";
import { cx, useControllable } from "./state.ts";

export type TabItem = { value: string; label: ReactNode; icon?: IconName | undefined; content: ReactNode };

export type TabsProps = {
  items: readonly TabItem[];
  value?: string | undefined;
  defaultValue?: string | undefined;
  onValueChange?: (value: string) => void;
  /** Accessible name of the tab list. */
  label?: string | undefined;
  className?: string;
};

const keyTargets: Partial<Record<string, (index: number, count: number) => number>> = {
  ArrowRight: (index) => index + 1,
  ArrowLeft: (index) => index - 1,
  Home: () => 0,
  End: (_, count) => count - 1,
};

/** Two to five sibling views of one subject, as a segmented control. */
export function Tabs({ items, value, defaultValue, onValueChange, label, className }: TabsProps) {
  const [chosen, setCurrent] = useControllable(value, defaultValue ?? items[0]?.value ?? "", onValueChange);
  // A chosen value missing from items (the tab was removed) falls back to the first, so the list keeps its tab stop.
  const active = items.find((item) => item.value === chosen) ?? items[0];
  const current = active?.value;
  const id = useId();
  const tabs = useRef(new Map<string, HTMLButtonElement>());
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = keyTargets[event.key];
    if (!target || !active) return;
    const next = items[(target(items.indexOf(active), items.length) + items.length) % items.length];
    if (!next) return;
    event.preventDefault();
    setCurrent(next.value);
    tabs.current.get(next.value)?.focus();
  };
  return (
    <div className={cx("ag-tabs", className)}>
      <div className="ag-tablist" role="tablist" aria-label={label} onKeyDown={move}>
        {items.map((item) => (
          <button
            key={item.value}
            type="button"
            role="tab"
            id={`${id}-tab-${item.value}`}
            aria-selected={item.value === current}
            aria-controls={`${id}-panel`}
            tabIndex={item.value === current ? 0 : -1}
            className="ag-tab"
            ref={(node) => {
              if (node) tabs.current.set(item.value, node);
              else tabs.current.delete(item.value);
            }}
            onClick={() => setCurrent(item.value)}
          >
            {item.icon ? <Icon name={item.icon} /> : null}
            {item.label}
          </button>
        ))}
      </div>
      <div
        className="ag-tabpanel"
        role="tabpanel"
        id={`${id}-panel`}
        aria-labelledby={current === undefined ? undefined : `${id}-tab-${current}`}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the ARIA tabs pattern makes the panel focusable so keyboard users reach its text.
        tabIndex={0}
      >
        {active?.content}
      </div>
    </div>
  );
}
