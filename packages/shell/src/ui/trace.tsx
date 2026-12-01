import { type DynamicToolUIPart, getToolName, type ToolUIPart } from "ai";
import { type ReactNode, useId, useState } from "react";
import { Status, type Tone } from "./badge";
import { Shimmer } from "./feedback";
import { formatValue } from "./format-value.ts";
import { Icon } from "./icon";
import { cx } from "./state.ts";

type DisclosureProps = {
  /** Controlled when set. */
  open?: boolean | undefined;
  /** Followed until the person opens or closes it, so a part can open while it streams or when it fails. */
  defaultOpen?: boolean | undefined;
  onOpenChange?: (open: boolean) => void;
  className?: string | undefined;
};

/** The one collapsible every line of the agent's trace shares: a quiet line that opens onto a hairline. */
function Disclosure({
  open,
  defaultOpen = false,
  onOpenChange,
  className,
  label,
  meta,
  children,
}: DisclosureProps & { label: ReactNode; meta?: ReactNode; children: ReactNode }) {
  const [chosen, setChosen] = useState<boolean>();
  const isOpen = open ?? chosen ?? defaultOpen;
  const id = useId();
  return (
    <div className={cx("ag-disclosure", className)} data-open={isOpen || undefined}>
      <button
        type="button"
        className="ag-disclosure-trigger"
        aria-expanded={isOpen}
        aria-controls={isOpen ? id : undefined}
        onClick={() => {
          setChosen(!isOpen);
          onOpenChange?.(!isOpen);
        }}
      >
        <span className="ag-disclosure-label">{label}</span>
        {meta}
        <Icon name="chevron-down" className="ag-disclosure-chevron" />
      </button>
      {isOpen ? (
        <div className="ag-disclosure-content" id={id}>
          {children}
        </div>
      ) : null}
    </div>
  );
}

export type ReasoningProps = DisclosureProps & {
  isStreaming?: boolean;
  /** Seconds of thinking, shown once the part has closed. */
  duration?: number | undefined;
  children?: ReactNode;
};

/** The model's thinking: open while it streams, folded once it ends. */
export function Reasoning({
  isStreaming = false,
  duration,
  defaultOpen,
  className,
  children,
  ...props
}: ReasoningProps) {
  const label = isStreaming ? (
    <Shimmer live={false}>Pensando…</Shimmer>
  ) : duration ? (
    `Pensó durante ${duration} s`
  ) : (
    "Razonamiento"
  );
  return (
    <Disclosure
      className={cx("ag-reasoning", className)}
      label={label}
      defaultOpen={defaultOpen ?? isStreaming}
      {...props}
    >
      <div className="ag-reasoning-text">{children}</div>
    </Disclosure>
  );
}

export type ToolPart = ToolUIPart | DynamicToolUIPart;

const toolStates: Record<ToolPart["state"], { label: string; tone: Tone; live?: boolean }> = {
  "input-streaming": { label: "Preparando", tone: "neutral", live: true },
  "input-available": { label: "En curso", tone: "primary", live: true },
  "approval-requested": { label: "Espera aprobación", tone: "warning" },
  "approval-responded": { label: "Aprobada", tone: "primary" },
  "output-available": { label: "Completada", tone: "success" },
  "output-error": { label: "Error", tone: "destructive" },
  "output-denied": { label: "Denegada", tone: "neutral" },
};

function ToolSection({ label, children }: { label: string; children: string }) {
  return (
    <div className="ag-tool-section">
      <p className="ag-label">{label}</p>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: the box scrolls, so a keyboard must be able to reach it. */}
      <pre className="ag-tool-pre" tabIndex={0}>
        {children}
      </pre>
    </div>
  );
}

/** A detail of a tool call that the caller has validated and allows a person to see. */
export type ToolField = { label: string; value: unknown };

/** Checks a completed part and returns what a person may see of it, or undefined to show nothing. */
export type ToolDetails = (part: ToolPart) => ToolField[] | undefined;

const toolFailed = "La herramienta no pudo terminar.";

const allowed = (part: ToolPart, details: ToolDetails | undefined) => {
  if (part.state !== "output-available" || !details) return undefined;
  try {
    return details(part);
  } catch {
    return undefined;
  }
};

/**
 * What an open line shows. It is its own component so that a closed line never reads the part. The model's arguments,
 * the output and `errorText` are never shown as they are: only fields that `details` validated, once the call completed.
 */
function ToolDetail({ part, details }: { part: ToolPart; details: ToolDetails | undefined }) {
  if (part.state === "output-error") {
    return (
      <p className="ag-error">
        <Icon name="circle-alert" size={14} />
        {toolFailed}
      </p>
    );
  }
  const fields = allowed(part, details);
  if (fields?.length) {
    return fields.map(({ label, value }) => (
      <ToolSection key={label} label={label}>
        {formatValue(value)}
      </ToolSection>
    ));
  }
  const done = part.state === "output-available" || part.state === "output-denied";
  return <p className="ag-tool-note">{done ? "Sin detalles que mostrar." : "Sin detalles todavía."}</p>;
}

export type ToolProps = DisclosureProps & {
  /** An AI SDK tool part. The line shows its name and state; nothing else of the part is shown unless `details` allows it. */
  part: ToolPart;
  /** The fields a person may see once the call completed, validated by the caller. Without it, an open line has none. */
  details?: ToolDetails | undefined;
  /** A human title instead of the code name. */
  title?: ReactNode;
};

/** One tool call as a line of the trace: its code name and its state as a dot and a word. Opens on error. */
export function Tool({ part, details, title, defaultOpen, className, ...props }: ToolProps) {
  const denied = part.state === "approval-responded" && !part.approval.approved;
  const state = toolStates[denied ? "output-denied" : part.state];
  return (
    <Disclosure
      className={cx("ag-tool", className)}
      label={title ?? getToolName(part)}
      meta={
        <Status tone={state.tone} live={state.live ?? false}>
          {state.label}
        </Status>
      }
      defaultOpen={defaultOpen ?? part.state === "output-error"}
      {...props}
    >
      <ToolDetail part={part} details={details} />
    </Disclosure>
  );
}

export type SourceItem = { id: string; label: string };

export type SourcesProps = DisclosureProps & {
  /** Approved sources, shown by label. */
  sources: SourceItem[];
  /** Sources that could not be read, as sentences, one per source. The label counts them all; a sentence shows once. */
  failures?: string[];
  /** Makes each label a button that opens the source, in a dialog the caller owns. */
  onOpen?: ((source: SourceItem) => void) | undefined;
  disabled?: boolean;
};

const fuentes = (count: number) => (count === 1 ? "1 fuente" : `${count} fuentes`);

/** What a reply read, numbered, and what it could not read. Opens when a source failed. */
export function Sources({
  sources,
  failures = [],
  onOpen,
  disabled = false,
  defaultOpen,
  className,
  ...props
}: SourcesProps) {
  if (!sources.length && !failures.length) return null;
  const label = !failures.length
    ? fuentes(sources.length)
    : !sources.length
      ? `${fuentes(failures.length)} sin leer`
      : `${fuentes(sources.length)} · ${failures.length} sin leer`;
  return (
    <Disclosure
      className={cx("ag-sources", className)}
      label={label}
      defaultOpen={defaultOpen ?? failures.length > 0}
      {...props}
    >
      {sources.length ? (
        <ol className="ag-source-list">
          {sources.map((source, index) => (
            <li key={source.id}>
              <span className="ag-citation-index" aria-hidden="true">
                {index + 1}
              </span>
              {onOpen ? (
                <button
                  type="button"
                  className="ag-source-open"
                  aria-haspopup="dialog"
                  disabled={disabled}
                  onClick={() => onOpen(source)}
                >
                  {source.label}
                </button>
              ) : (
                <span>{source.label}</span>
              )}
            </li>
          ))}
        </ol>
      ) : null}
      {[...new Set(failures)].map((failure) => (
        <p key={failure} className="ag-error">
          <Icon name="circle-alert" size={14} />
          {failure}
        </p>
      ))}
    </Disclosure>
  );
}
