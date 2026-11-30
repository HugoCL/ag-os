import { icons } from "./icons.js";

export const cx = (...parts) => parts.filter(Boolean).join(" ");
const { useState, useRef, useEffect, useId } = React;

/** Controlled-or-uncontrolled state, the pattern every stateful component here uses. */
export function useControllable(value, fallback, onChange) {
  const [inner, setInner] = useState(fallback);
  const current = value !== undefined ? value : inner;
  const set = (next) => {
    if (value === undefined) setInner(next);
    if (onChange) onChange(next);
  };
  return [current, set];
}

export function Icon({ name, size = 16, label, className, ...props }) {
  return (
    <svg
      className={cx("ag-icon", className)}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      dangerouslySetInnerHTML={{ __html: icons[name] || "" }}
      {...props}
    />
  );
}
Icon.names = Object.keys(icons);

export function Button({
  variant = "default",
  size = "md",
  icon,
  loading = false,
  className,
  children,
  type = "button",
  disabled,
  ...props
}) {
  return (
    <button
      type={type}
      className={cx("ag-btn", `ag-btn-${variant}`, `ag-btn-${size}`, className)}
      disabled={disabled}
      aria-busy={loading || undefined}
      {...props}
    >
      {loading ? <Icon name="loader-circle" className="ag-spin" /> : icon ? <Icon name={icon} /> : null}
      {children}
    </button>
  );
}

const toneIcon = { success: "circle-check", warning: "triangle-alert", destructive: "circle-alert", primary: "info" };

export function Badge({ tone = "neutral", icon, className, children, ...props }) {
  const dot = !icon && tone !== "neutral" && tone !== "signal";
  return (
    <span className={cx("ag-badge", `ag-badge-${tone}`, className)} {...props}>
      {icon ? <Icon name={icon} size={12} /> : dot ? <span className="ag-dot" /> : null}
      {children}
    </span>
  );
}

/** A dot and a word, with no box: the quiet way to state where something stands. */
export function Status({ tone = "neutral", live = false, className, children }) {
  return (
    <span className={cx("ag-status", `ag-status-${tone}`, live && "ag-status-live", className)}>
      <span className="ag-dot" />
      {children}
    </span>
  );
}

export function Input({ invalid, className, ...props }) {
  return <input className={cx("ag-input", className)} aria-invalid={invalid || undefined} {...props} />;
}

export function Textarea({ invalid, className, rows = 3, ...props }) {
  return (
    <textarea className={cx("ag-input ag-textarea", className)} rows={rows} aria-invalid={invalid || undefined} {...props} />
  );
}

/** A listbox the system draws itself: a trigger and a popover of options, not the browser's menu. */
export function Select({
  options = [],
  value,
  defaultValue,
  onValueChange,
  placeholder = "Selecciona…",
  name,
  id,
  disabled = false,
  invalid = false,
  variant = "field",
  defaultOpen = false,
  className,
  "aria-describedby": describedBy,
  "aria-label": ariaLabel,
}) {
  const items = options.map((option) => (typeof option === "string" ? { value: option, label: option } : option));
  const [current, setCurrent] = useControllable(value, defaultValue, onValueChange);
  const [open, setOpen] = useState(defaultOpen);
  const [active, setActive] = useState(-1);
  const [up, setUp] = useState(false);
  const root = useRef(null);
  const list = useRef(null);
  const button = useRef(null);
  const typed = useRef({ text: "", at: 0 });
  const uid = useId();
  const base = id || uid;
  const selectedIndex = items.findIndex((item) => item.value === current);
  const selected = items[selectedIndex];
  const enabled = (index) => items[index] && !items[index].disabled;
  const step = (from, by) => {
    let index = from;
    for (let n = 0; n < items.length; n++) {
      index = (index + by + items.length) % items.length;
      if (enabled(index)) return index;
    }
    return from;
  };
  const show = () => {
    setActive(enabled(selectedIndex) ? selectedIndex : step(-1, 1));
    setOpen(true);
  };
  const hide = (refocus) => {
    setOpen(false);
    if (refocus && button.current) button.current.focus();
  };
  const choose = (index) => {
    if (!enabled(index)) return;
    setCurrent(items[index].value);
    hide(true);
  };

  useEffect(() => {
    if (!open) return undefined;
    const box = root.current.getBoundingClientRect();
    const height = list.current ? list.current.offsetHeight : 0;
    setUp(window.innerHeight - box.bottom < height + 8 && box.top > height + 8);
    const outside = (event) => {
      if (root.current && !root.current.contains(event.target)) setOpen(false);
    };
    document.addEventListener("mousedown", outside);
    return () => document.removeEventListener("mousedown", outside);
  }, [open]);

  useEffect(() => {
    const node = open && active >= 0 && list.current ? list.current.children[active] : null;
    if (node && list.current.scrollHeight > list.current.clientHeight) node.scrollIntoView({ block: "nearest" });
  }, [open, active]);

  const onKeyDown = (event) => {
    const key = event.key;
    if (key.length === 1 && key !== " ") {
      const now = Date.now();
      typed.current = { text: (now - typed.current.at > 600 ? "" : typed.current.text) + key.toLowerCase(), at: now };
      const match = items.findIndex((item, index) => enabled(index) && String(item.label).toLowerCase().indexOf(typed.current.text) === 0);
      if (match >= 0) {
        if (open) setActive(match);
        else setCurrent(items[match].value);
      }
      return;
    }
    if (!open) {
      if (key === "ArrowDown" || key === "ArrowUp" || key === "Enter" || key === " ") {
        event.preventDefault();
        show();
      }
      return;
    }
    if (key === "Tab") return setOpen(false);
    const next = { ArrowDown: step(active, 1), ArrowUp: step(active, -1), Home: step(-1, 1), End: step(0, -1) }[key];
    if (next !== undefined) {
      event.preventDefault();
      setActive(next);
    } else if (key === "Enter" || key === " ") {
      event.preventDefault();
      choose(active);
    } else if (key === "Escape") {
      event.preventDefault();
      hide(true);
    }
  };

  return (
    <span className={cx("ag-select", `ag-select-${variant}`, className)} ref={root} data-open={open || undefined}>
      <button
        type="button"
        ref={button}
        id={base}
        className={cx("ag-select-trigger", variant === "field" && "ag-input")}
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={`${base}-list`}
        aria-activedescendant={open && active >= 0 ? `${base}-option-${active}` : undefined}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        aria-label={ariaLabel}
        disabled={disabled}
        onClick={() => (open ? hide(false) : show())}
        onKeyDown={onKeyDown}
      >
        <span className={cx("ag-select-value", !selected && "ag-muted")}>{selected ? selected.label : placeholder}</span>
        <Icon name="chevron-down" size={14} className="ag-select-chevron" />
      </button>
      {name ? <input type="hidden" name={name} value={current === undefined ? "" : current} /> : null}
      {open ? (
        <ul className="ag-select-list" role="listbox" id={`${base}-list`} ref={list} data-side={up ? "up" : "down"} aria-label={ariaLabel}>
          {items.map((item, index) => (
            <li
              key={item.value}
              id={`${base}-option-${index}`}
              role="option"
              className="ag-select-option"
              aria-selected={index === selectedIndex}
              aria-disabled={item.disabled || undefined}
              data-active={index === active || undefined}
              onMouseEnter={() => enabled(index) && setActive(index)}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(index)}
            >
              <span className="ag-choice-text">
                <span>{item.label}</span>
                {item.description ? <span className="ag-hint">{item.description}</span> : null}
              </span>
              {index === selectedIndex ? <Icon name="check" size={14} /> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </span>
  );
}

export function Checkbox({ label, description, className, ...props }) {
  return (
    <label className={cx("ag-choice", className)}>
      <input type="checkbox" className="ag-check" {...props} />
      <span className="ag-choice-text">
        <span>{label}</span>
        {description ? <span className="ag-hint">{description}</span> : null}
      </span>
    </label>
  );
}

export function Switch({ label, description, className, ...props }) {
  return (
    <label className={cx("ag-choice", className)}>
      <input type="checkbox" role="switch" className="ag-switch" {...props} />
      <span className="ag-choice-text">
        <span>{label}</span>
        {description ? <span className="ag-hint">{description}</span> : null}
      </span>
    </label>
  );
}

/** Label, hint and error around one control. Wires `id`, `aria-describedby` and `aria-invalid` into its child. */
export function Field({ label, hint, error, required, className, children }) {
  const id = useId();
  const describedBy = error ? `${id}-error` : hint ? `${id}-hint` : undefined;
  const control = React.isValidElement(children)
    ? React.cloneElement(children, { id: children.props.id || id, "aria-describedby": describedBy, invalid: error ? true : children.props.invalid })
    : children;
  return (
    <div className={cx("ag-field", className)}>
      <label className="ag-field-label" htmlFor={(React.isValidElement(children) && children.props.id) || id}>
        {label}
        {required ? <span className="ag-hint"> (obligatorio)</span> : null}
      </label>
      {control}
      {error ? (
        <p className="ag-error" id={`${id}-error`}>
          <Icon name="circle-alert" size={14} />
          {error}
        </p>
      ) : hint ? (
        <p className="ag-hint" id={`${id}-hint`}>
          {hint}
        </p>
      ) : null}
    </div>
  );
}

export function Card({ title, description, action, footer, className, children, ...props }) {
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

export function Alert({ tone = "primary", title, action, className, children, ...props }) {
  return (
    <div className={cx("ag-alert", `ag-alert-${tone}`, className)} role={tone === "destructive" ? "alert" : "status"} {...props}>
      <span className="ag-alert-icon">
        <Icon name={toneIcon[tone] || "info"} size={16} />
      </span>
      <div className="ag-alert-body">
        {title ? <p className="ag-alert-title">{title}</p> : null}
        {children ? <div className="ag-alert-text">{children}</div> : null}
      </div>
      {action}
    </div>
  );
}

export function Avatar({ name = "", src, kind = "user", size = 32, className }) {
  const initials = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => word[0].toUpperCase())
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

export function Tabs({ items = [], value, defaultValue, onValueChange, label, className }) {
  const [current, setCurrent] = useControllable(value, defaultValue ?? (items[0] && items[0].value), onValueChange);
  const id = useId();
  const refs = useRef({});
  const move = (event) => {
    const index = items.findIndex((item) => item.value === current);
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const next = items[(index + step + items.length) % items.length];
    setCurrent(next.value);
    refs.current[next.value]?.focus();
  };
  const active = items.find((item) => item.value === current);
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
            ref={(node) => (refs.current[item.value] = node)}
            onClick={() => setCurrent(item.value)}
          >
            {item.icon ? <Icon name={item.icon} /> : null}
            {item.label}
          </button>
        ))}
      </div>
      <div className="ag-tabpanel" role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-tab-${current}`} tabIndex={0}>
        {active ? active.content : null}
      </div>
    </div>
  );
}

/** Native <dialog>, like the Shell's own. `inline` renders it in the flow for docs and embedded previews. */
export function Dialog({ open = false, onOpenChange, title, description, footer, inline = false, size = "md", className, children }) {
  const ref = useRef(null);
  const id = useId();
  useEffect(() => {
    const node = ref.current;
    if (!node || inline) return;
    if (open && !node.open) node.showModal();
    if (!open && node.open) node.close();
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
        <Button variant="ghost" size="icon" aria-label="Cerrar" onClick={() => onOpenChange && onOpenChange(false)}>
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
  if (inline) return <div role="dialog" {...shared}>{body}</div>;
  return (
    <dialog ref={ref} {...shared} onClose={() => onOpenChange && onOpenChange(false)}>
      {body}
    </dialog>
  );
}

export function Progress({ value = 0, max = 100, label, tone = "primary", className }) {
  const percent = Math.max(0, Math.min(100, (value / max) * 100));
  return (
    <div className={cx("ag-progress", className)}>
      {label ? (
        <div className="ag-progress-label">
          <span>{label}</span>
          <span className="ag-hint">{Math.round(percent)} %</span>
        </div>
      ) : null}
      <div className="ag-progress-track" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={max} aria-valuenow={value}>
        <div className={cx("ag-progress-bar", `ag-fill-${tone}`)} style={{ width: `${percent}%` }} />
      </div>
    </div>
  );
}

export function Skeleton({ width = "100%", height = "1em", radius, className }) {
  return <span className={cx("ag-skeleton", className)} style={{ width, height, borderRadius: radius }} aria-hidden="true" />;
}

export function Kbd({ children }) {
  return <kbd className="ag-kbd">{children}</kbd>;
}
