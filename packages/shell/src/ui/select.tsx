import { type KeyboardEvent, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { FieldControlProps } from "./field";
import { Icon } from "./icon";
import { closedListbox, type ListboxState, listboxKey, openListbox } from "./listbox.ts";
import { cx, useControllable } from "./state.ts";

export type SelectOption = { value: string; label: string; description?: string; disabled?: boolean };

export type SelectProps = FieldControlProps & {
  options: ReadonlyArray<string | SelectOption>;
  value?: string | undefined;
  defaultValue?: string | undefined;
  onValueChange?: (value: string) => void;
  /** Shown while nothing is chosen. */
  placeholder?: string;
  /** Adds a hidden input so the value posts with a form. */
  name?: string | undefined;
  disabled?: boolean;
  /** `field` looks like an Input; `ghost` is a word and a chevron for a toolbar. */
  variant?: "field" | "ghost";
  /** Documentation only: render with the list open. */
  defaultOpen?: boolean;
  className?: string;
  "aria-label"?: string | undefined;
};

/** The nearest box that clips the list: a scrolling ancestor such as a Dialog, or the window. */
function clipBounds(node: HTMLElement) {
  for (let parent = node.parentElement; parent; parent = parent.parentElement) {
    if (getComputedStyle(parent).overflowY !== "visible") {
      const box = parent.getBoundingClientRect();
      return { top: Math.max(0, box.top), bottom: Math.min(window.innerHeight, box.bottom) };
    }
  }
  return { top: 0, bottom: window.innerHeight };
}

/** A listbox the system draws itself: a trigger and a popover of options, not the browser's menu. */
export function Select({
  options,
  value,
  defaultValue,
  onValueChange,
  placeholder = "Selecciona…",
  name,
  id,
  disabled = false,
  invalid = false,
  required = false,
  variant = "field",
  defaultOpen = false,
  className,
  "aria-describedby": describedBy,
  "aria-label": ariaLabel,
}: SelectProps) {
  const items = options.map((option) => (typeof option === "string" ? { value: option, label: option } : option));
  const [current, setCurrent] = useControllable<string | undefined>(value, defaultValue, (next) => {
    if (next !== undefined) onValueChange?.(next);
  });
  const selected = items.findIndex((item) => item.value === current);
  const [listbox, setListbox] = useState<ListboxState>(() =>
    defaultOpen ? openListbox(items, selected) : closedListbox,
  );
  const [up, setUp] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const uid = useId();
  const base = id ?? uid;
  const { open, active } = listbox;

  const choose = (index: number) => {
    const item = items[index];
    if (!item || item.disabled) return;
    setCurrent(item.value);
    setListbox((state) => ({ ...state, open: false, active: -1 }));
    trigger.current?.focus();
  };

  useLayoutEffect(() => {
    if (!open || !root.current || !list.current) return;
    const box = root.current.getBoundingClientRect();
    const bounds = clipBounds(root.current);
    const height = list.current.offsetHeight + 8;
    setUp(bounds.bottom - box.bottom < height && box.top - bounds.top > height);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setListbox((state) => ({ ...state, open: false }));
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  useEffect(() => {
    const node = open && active >= 0 ? list.current?.children[active] : undefined;
    if (node && list.current && list.current.scrollHeight > list.current.clientHeight) {
      node.scrollIntoView({ block: "nearest" });
    }
  }, [open, active]);

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const modified = event.ctrlKey || event.metaKey || event.altKey;
    const result = listboxKey(items, selected, listbox, event.key, Date.now(), modified);
    // Escape on an open list closes the list only, not a Dialog around it.
    if (result.handled) event.preventDefault();
    if (result.handled && event.key === "Escape") event.stopPropagation();
    setListbox(result.state);
    if (result.choose !== undefined) {
      const item = items[result.choose];
      if (item) setCurrent(item.value);
    }
  };

  const chosen = items[selected];
  return (
    <span className={cx("ag-select", `ag-select-${variant}`, className)} ref={root} data-open={open || undefined}>
      <button
        type="button"
        ref={trigger}
        id={base}
        className={cx("ag-select-trigger", variant === "field" && "ag-input")}
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={`${base}-list`}
        aria-activedescendant={open && active >= 0 ? `${base}-option-${active}` : undefined}
        aria-invalid={invalid || undefined}
        aria-required={required || undefined}
        aria-describedby={describedBy}
        aria-label={ariaLabel}
        disabled={disabled}
        onClick={() =>
          setListbox((state) => (state.open ? { ...state, open: false } : openListbox(items, selected, state)))
        }
        onKeyDown={onKeyDown}
      >
        <span className={cx("ag-select-value", !chosen && "ag-muted")}>{chosen ? chosen.label : placeholder}</span>
        <Icon name="chevron-down" size={14} className="ag-select-chevron" />
      </button>
      {name ? <input type="hidden" name={name} value={current ?? ""} /> : null}
      {open ? (
        <div
          className="ag-select-list"
          role="listbox"
          id={`${base}-list`}
          ref={list}
          data-side={up ? "up" : "down"}
          aria-label={ariaLabel}
        >
          {items.map((item, index) => (
            // biome-ignore lint/a11y/useFocusableInteractive: focus stays on the combobox, which points here with aria-activedescendant.
            // biome-ignore lint/a11y/useKeyWithClickEvents: the combobox owns the keyboard.
            <div
              key={item.value}
              id={`${base}-option-${index}`}
              role="option"
              className="ag-select-option"
              aria-selected={index === selected}
              aria-disabled={item.disabled || undefined}
              data-active={index === active || undefined}
              onPointerEnter={() => !item.disabled && setListbox((state) => ({ ...state, active: index }))}
              onPointerDown={(event) => event.preventDefault()}
              onClick={() => choose(index)}
            >
              <span className="ag-choice-text">
                <span>{item.label}</span>
                {item.description ? <span className="ag-hint">{item.description}</span> : null}
              </span>
              {index === selected ? (
                <Icon name="check" size={14} />
              ) : item.disabled ? (
                <Icon name="lock" size={14} />
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
    </span>
  );
}
