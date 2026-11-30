import { Badge, Button, Kbd, cx } from "./primitives.jsx";

const visibility = {
  private: { label: "Privada", icon: "lock", tone: "neutral" },
  shared: { label: "Compartida", icon: "users", tone: "primary" },
  blueprint: { label: "Blueprint", icon: "blocks", tone: "primary" },
};

/** One App in a list: its name, who can see it, and whether it holds data from an approved source. */
export function AppCard({ name, description, visibility: v = "private", sourced = false, updated, href, actions, className }) {
  const vis = visibility[v] || visibility.private;
  const Title = href ? "a" : "span";
  return (
    <article className={cx("ag-app", className)}>
      <span className="ag-app-mark" aria-hidden="true">
        {(name || "").trim().charAt(0).toUpperCase()}
      </span>
      <div className="ag-app-main">
        <h3 className="ag-card-title">
          <Title href={href} className="ag-app-link">{name}</Title>
        </h3>
        {description ? <p className="ag-hint">{description}</p> : null}
        <div className="ag-app-meta">
          <Badge tone={vis.tone} icon={vis.icon}>{vis.label}</Badge>
          {sourced ? <Badge tone="warning" icon="database">Con datos de fuentes</Badge> : null}
          {updated ? <span className="ag-hint">{updated}</span> : null}
        </div>
      </div>
      {actions ? <div className="ag-app-actions">{actions}</div> : null}
    </article>
  );
}

/** The left rail: workspace, new chat, chats, apps. It sits on the paper, with no edge of its own. */
export function Rail({ workspace = "Personal", chats = [], apps = [], current, onNew, onSelect, shortcut = "⌘K", footer, className }) {
  const row = (item, kind) => (
    <li key={item.id}>
      <a
        href={item.href || "#"}
        className="ag-rail-row"
        aria-current={item.id === current ? "page" : undefined}
        onClick={(event) => {
          if (onSelect) {
            event.preventDefault();
            onSelect(item, kind);
          }
        }}
      >
        {item.title}
      </a>
    </li>
  );
  return (
    <nav className={cx("ag-rail", className)} aria-label="Navegación">
      <div className="ag-rail-workspace">
        <span className="ag-rail-mark" aria-hidden="true">{workspace.trim().charAt(0).toUpperCase()}</span>
        <span>
          <span className="ag-label">Workspace</span>
          <b>{workspace}</b>
        </span>
      </div>
      <Button variant="outline" icon="plus" className="ag-rail-new" onClick={onNew}>
        <span style={{ flex: 1, textAlign: "start" }}>Nuevo chat</span>
        {shortcut ? <Kbd>{shortcut}</Kbd> : null}
      </Button>
      <div className="ag-rail-section">
        <h2 className="ag-label">Chats</h2>
        {chats.length ? <ul>{chats.map((chat) => row(chat, "chat"))}</ul> : <p className="ag-hint">Aún no tienes chats.</p>}
      </div>
      <div className="ag-rail-section">
        <h2 className="ag-label">Apps</h2>
        {apps.length ? <ul>{apps.map((app) => row(app, "app"))}</ul> : <p className="ag-hint">Aún no tienes apps.</p>}
      </div>
      {footer ? <div className="ag-rail-footer">{footer}</div> : null}
    </nav>
  );
}

/** The Shell's layout: the rail on the paper and the content in one inset panel. */
export function ShellFrame({ rail, title, meta, actions, className, children }) {
  return (
    <div className={cx("ag-shell", className)}>
      {rail}
      <main className="ag-shell-panel">
        <header className="ag-shell-bar">
          <h1 className="ag-shell-title">{title}</h1>
          {meta}
          {actions}
        </header>
        <div className="ag-shell-body">{children}</div>
      </main>
    </div>
  );
}

const modes = [
  ["light", "Claro"],
  ["dark", "Oscuro"],
  ["system", "Sistema"],
];

/** The body of Configuración: pick a Theme preset and light, dark or system mode. */
export function ThemeSettings({ presets = [], preset, mode = "system", onChange, className }) {
  const emit = (next) => onChange && onChange({ preset, mode, ...next });
  return (
    <div className={cx("ag-theme-settings", className)}>
      <fieldset className="ag-fieldset">
        <legend className="ag-label">Tema</legend>
        <div className="ag-preset-grid">
          {presets.map((p) => (
            <label key={p.id} className="ag-preset" data-checked={p.id === preset || undefined}>
              <input type="radio" name="ag-preset" checked={p.id === preset} onChange={() => emit({ preset: p.id })} />
              <span className="ag-preset-swatches" aria-hidden="true">
                {(p.swatches || []).map((color, index) => (
                  <span key={index} style={{ background: color }} />
                ))}
              </span>
              <span>{p.name}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset className="ag-fieldset">
        <legend className="ag-label">Apariencia</legend>
        <div className="ag-segment">
          {modes.map(([value, label]) => (
            <label key={value}>
              <input type="radio" name="ag-mode" checked={mode === value} onChange={() => emit({ mode: value })} />
              {label}
            </label>
          ))}
        </div>
      </fieldset>
    </div>
  );
}
