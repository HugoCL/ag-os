import { type MouseEvent, type ReactNode, useEffect, useId, useRef, useSyncExternalStore } from "react";
import { Badge, type Tone } from "./badge";
import { Button } from "./button";
import { Kbd } from "./feedback";
import { Icon, type IconName } from "./icon";
import { isPlainClick } from "./plain-click.ts";
import {
  markCurrent,
  narrowRail,
  type RailItem,
  type RailKind,
  type RailRow,
  railDismissed,
  railFocus,
  railSections,
} from "./rail.ts";
import { cx, useControllable } from "./state.ts";

export type { RailItem, RailKind };

const visibilities = {
  private: { label: "Privada", icon: "lock", tone: "neutral" },
  shared: { label: "Compartida", icon: "users", tone: "primary" },
  blueprint: { label: "Blueprint", icon: "blocks", tone: "primary" },
} as const satisfies Record<string, { label: string; icon: IconName; tone: Tone }>;

export type AppVisibility = keyof typeof visibilities;

export type AppCardProps = {
  name: string;
  description?: ReactNode;
  visibility?: AppVisibility;
  /** The app has effective source requirements, possibly inherited, so it cannot be shared. */
  sourced?: boolean;
  updated?: string;
  href?: string;
  actions?: ReactNode;
  className?: string;
};

/** One App in a list: its name, who can see it, and whether it has effective source requirements. */
export function AppCard({
  name,
  description,
  visibility = "private",
  sourced = false,
  updated,
  href,
  actions,
  className,
}: AppCardProps) {
  const shown = visibilities[visibility];
  return (
    <article className={cx("ag-app", className)}>
      <span className="ag-app-mark" aria-hidden="true">
        {name.trim().charAt(0).toUpperCase()}
      </span>
      <div className="ag-app-main">
        <h2 className="ag-card-title">
          {href ? (
            <a href={href} className="ag-app-link">
              {name}
            </a>
          ) : (
            <span className="ag-app-link">{name}</span>
          )}
        </h2>
        {description ? <p className="ag-hint">{description}</p> : null}
        <div className="ag-app-meta">
          <Badge tone={shown.tone} icon={shown.icon}>
            {shown.label}
          </Badge>
          {sourced ? (
            <Badge tone="warning" icon="database">
              Con datos de fuentes
            </Badge>
          ) : null}
          {updated ? <span className="ag-hint">{updated}</span> : null}
        </div>
      </div>
      {actions ? <div className="ag-app-actions">{actions}</div> : null}
    </article>
  );
}

export type RailProps = {
  workspace?: string;
  /** Replaces the workspace's name, for a person in more than one: a ghost `Select`. */
  workspacePicker?: ReactNode;
  /** The preset's logo, in place of the workspace's initial. */
  logo?: string | undefined;
  /** Destinations that are not a chat or an app, such as Agentes, as rows under Nuevo chat. */
  views?: readonly RailItem[] | undefined;
  /** Leave a list `undefined` until it loads: an empty array says "Aún no tienes …". */
  chats?: readonly RailItem[] | undefined;
  apps?: readonly RailItem[] | undefined;
  /** Id of the chat or app on screen. */
  current?: string | undefined;
  onNew?: () => void;
  /** Called for a plain click on a row or on the Apps heading; modified clicks keep the browser's behaviour. */
  onSelect?: (item: RailItem, kind: RailKind) => void;
  /** The app list. The Apps heading links to it. */
  appsHref?: string | undefined;
  /** The app list is on screen, so the Apps heading is the current place. */
  appsCurrent?: boolean | undefined;
  /** Adds a Crear app button beside the Apps heading. */
  onCreateApp?: (() => void) | undefined;
  /** A key hint on Nuevo chat. Pass one only for a shortcut that works. */
  shortcut?: string;
  footer?: ReactNode;
  className?: string;
};

/** The left rail: workspace, new chat, chats, apps. It sits on the paper, with no edge of its own. */
export function Rail({
  workspace = "Personal",
  workspacePicker,
  logo,
  views,
  chats,
  apps,
  current,
  onNew,
  onSelect,
  appsHref,
  appsCurrent,
  onCreateApp,
  shortcut,
  footer,
  className,
}: RailProps) {
  const follow = (item: RailItem, kind: RailKind) => (event: MouseEvent<HTMLAnchorElement>) => {
    if (!onSelect || !isPlainClick(event)) return;
    event.preventDefault();
    onSelect(item, kind);
  };
  const rows = (items: RailRow[], kind: RailKind) => (
    <ul>
      {items.map(({ current: isCurrent, ...item }) => (
        <li key={item.id}>
          <a
            href={item.href ?? "#"}
            className="ag-rail-row"
            aria-current={isCurrent ? "page" : undefined}
            onClick={follow(item, kind)}
          >
            {item.title}
          </a>
        </li>
      ))}
    </ul>
  );
  return (
    <nav className={cx("ag-rail", className)} aria-label="Navegación">
      <div className="ag-rail-workspace">
        {logo ? (
          <img className="ag-rail-mark ag-rail-logo" src={logo} alt="" />
        ) : (
          <span className="ag-rail-mark" aria-hidden="true">
            {workspace.trim().charAt(0).toUpperCase()}
          </span>
        )}
        <span className="ag-rail-workspace-name">
          <span className="ag-label">Workspace</span>
          {workspacePicker ?? <b>{workspace}</b>}
        </span>
      </div>
      <Button variant="outline" icon="plus" className="ag-rail-new" onClick={onNew}>
        <span className="ag-rail-new-label">Nuevo chat</span>
        {shortcut ? <Kbd>{shortcut}</Kbd> : null}
      </Button>
      {views?.length ? <div className="ag-rail-views">{rows(markCurrent(views, current), "view")}</div> : null}
      {railSections({ chat: chats, app: apps }, current).map((section) => {
        const listHref = section.kind === "app" ? appsHref : undefined;
        return (
          <div className="ag-rail-section" key={section.kind}>
            <div className="ag-rail-heading">
              <h2 className="ag-label">
                {listHref ? (
                  <a
                    href={listHref}
                    className="ag-rail-link"
                    aria-current={appsCurrent ? "page" : undefined}
                    onClick={follow({ id: listHref, title: section.label, href: listHref }, section.kind)}
                  >
                    {section.label}
                    <Icon name="chevron-right" size={12} />
                  </a>
                ) : (
                  section.label
                )}
              </h2>
              {section.kind === "app" && onCreateApp ? (
                <Button variant="ghost" size="icon" className="ag-btn-sm" aria-label="Crear app" onClick={onCreateApp}>
                  <Icon name="plus" />
                </Button>
              ) : null}
            </div>
            {section.rows?.length ? (
              rows(section.rows, section.kind)
            ) : section.rows ? (
              <p className="ag-hint">{section.empty}</p>
            ) : null}
          </div>
        );
      })}
      {footer ? <div className="ag-rail-footer">{footer}</div> : null}
    </nav>
  );
}

const subscribeNarrow = (notify: () => void) => {
  const query = window.matchMedia(narrowRail);
  query.addEventListener("change", notify);
  return () => query.removeEventListener("change", notify);
};
const isNarrow = () => window.matchMedia(narrowRail).matches;

const focusable = "a[href], button:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex='-1'])";

export type ShellFrameProps = {
  /** A Rail. Without one the frame is the panel alone, as on the sign-in screen. */
  rail?: ReactNode;
  /** The name of the open chat or app. */
  title: ReactNode;
  /** Badges beside the title. */
  meta?: ReactNode;
  /** Buttons at the end of the bar. */
  actions?: ReactNode;
  /** Whether the rail is open at 720px and below. Controlled when set; close it when the host navigates. */
  railOpen?: boolean | undefined;
  onRailOpenChange?: (open: boolean) => void;
  className?: string;
  children?: ReactNode;
};

/**
 * The Shell's layout: the rail on the paper and the content in one inset panel. At 720px and below the rail hides
 * behind a toggle in the bar and opens over the panel; Escape or a press outside closes it.
 */
export function ShellFrame({
  rail,
  title,
  meta,
  actions,
  railOpen,
  onRailOpenChange,
  className,
  children,
}: ShellFrameProps) {
  const [open, setOpen] = useControllable(railOpen, false, onRailOpenChange);
  const narrow = useSyncExternalStore(subscribeNarrow, isNarrow);
  const shown = Boolean(rail) && narrow && open;
  const railId = useId();
  const box = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const was = useRef({ narrow, open: shown });
  // Chromium drops focus from a control the narrowing window hides before any resize or media event fires.
  const droppedFromRail = useRef(false);

  useEffect(() => {
    if (!narrow && open) setOpen(false);
  }, [narrow, open, setOpen]);

  const hasRail = Boolean(rail);
  useEffect(() => {
    const element = box.current;
    if (!hasRail || !element) return;
    const noteDrop = (event: FocusEvent) => {
      const control = event.target instanceof HTMLElement ? event.target : null;
      if (!event.relatedTarget && control && !control.checkVisibility()) droppedFromRail.current = true;
    };
    element.addEventListener("focusout", noteDrop);
    return () => element.removeEventListener("focusout", noteDrop);
  }, [hasRail]);

  // Runs after the commit that drops `inert` from the panel, so the toggle can take focus.
  useEffect(() => {
    const now = { narrow, open: shown };
    const focusInRail = droppedFromRail.current
      ? document.activeElement === document.body
      : Boolean(box.current?.contains(document.activeElement));
    const target = railFocus(was.current, now, focusInRail);
    was.current = now;
    droppedFromRail.current = false;
    if (target === "rail") {
      const controls = box.current?.querySelectorAll<HTMLElement>(focusable) ?? [];
      [...controls].find((control) => control !== close.current)?.focus();
    }
    if (target === "toggle") toggle.current?.focus();
  }, [shown, narrow]);

  useEffect(() => {
    if (!shown) return;
    const dismiss = (event: Event) => {
      const target = event.target instanceof Element ? event.target : null;
      const inDialog = Boolean(target?.closest("dialog"));
      const closes =
        event instanceof KeyboardEvent
          ? railDismissed({ type: "keydown", key: event.key, handled: event.defaultPrevented, inDialog })
          : railDismissed({
              type: "press",
              inside: Boolean(target && (box.current?.contains(target) || toggle.current?.contains(target))),
              inDialog,
            });
      if (closes) setOpen(false);
    };
    document.addEventListener("keydown", dismiss);
    document.addEventListener("click", dismiss);
    return () => {
      document.removeEventListener("keydown", dismiss);
      document.removeEventListener("click", dismiss);
    };
  }, [shown, setOpen]);

  return (
    <div className={cx("ag-shell", !rail && "ag-shell-bare", className)} data-rail-open={shown || undefined}>
      {rail ? (
        <div id={railId} ref={box} className="ag-shell-rail" data-open={shown || undefined}>
          {/* Escape and a click outside need a keyboard or a sighted tap; a screen reader on a phone needs a control. */}
          <Button
            ref={close}
            variant="ghost"
            size="icon"
            className="ag-shell-close"
            aria-label="Cerrar navegación"
            onClick={() => setOpen(false)}
          >
            <Icon name="x" />
          </Button>
          {rail}
        </div>
      ) : null}
      <main className="ag-shell-panel" inert={shown}>
        <header className="ag-shell-bar">
          {rail ? (
            <Button
              ref={toggle}
              variant="ghost"
              size="icon"
              className="ag-shell-toggle"
              aria-label="Navegación"
              aria-expanded={shown}
              aria-controls={railId}
              onClick={() => setOpen(!open)}
            >
              <Icon name="panel-left" />
            </Button>
          ) : null}
          <h1 className="ag-shell-title">{title}</h1>
          {meta}
          {actions}
        </header>
        <div className="ag-shell-body">{children}</div>
      </main>
    </div>
  );
}
