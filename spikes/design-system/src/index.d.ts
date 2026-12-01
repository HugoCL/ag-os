import type * as React from "react";
import type { UIMessage, ToolUIPart, DynamicToolUIPart, ChatStatus } from "ai";

type Tone = "neutral" | "primary" | "success" | "warning" | "destructive";

export interface StatusProps {
  tone?: Tone;
  /** Pulses the dot while the thing is still happening. */
  live?: boolean;
  className?: string;
  children: React.ReactNode;
}
export declare function Status(props: StatusProps): React.ReactElement;
type Disclosure = { open?: boolean; defaultOpen?: boolean; onOpenChange?: (open: boolean) => void };

/* ---------- Primitives ---------- */

export interface IconProps extends React.SVGAttributes<SVGSVGElement> {
  /** A Lucide icon name carried by the bundle. See `Icon.names`. */
  name: string;
  size?: number;
  /** Spanish accessible name. Omit when a word sits next to the icon. */
  label?: string;
}
export declare const Icon: ((props: IconProps) => React.ReactElement) & { names: string[] };

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "default" | "secondary" | "outline" | "ghost" | "destructive" | "link";
  size?: "sm" | "md" | "lg" | "icon";
  /** Leading Lucide icon name. */
  icon?: string;
  loading?: boolean;
}
export declare function Button(props: ButtonProps): React.ReactElement;

export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  /** `signal` is the one filled badge. The others show a dot, or the icon you pass. */
  tone?: Tone | "signal";
  icon?: string;
}
export declare function Badge(props: BadgeProps): React.ReactElement;

export interface InputProps extends React.InputHTMLAttributes<HTMLInputElement> { invalid?: boolean }
export declare function Input(props: InputProps): React.ReactElement;

export interface TextareaProps extends React.TextareaHTMLAttributes<HTMLTextAreaElement> { invalid?: boolean }
export declare function Textarea(props: TextareaProps): React.ReactElement;

export interface SelectOption { value: string; label: string; description?: string; disabled?: boolean }
export interface SelectProps {
  options: Array<string | SelectOption>;
  value?: string;
  defaultValue?: string;
  /** Fires only when the value changes; confirming the option already chosen does not fire it. */
  onValueChange?: (value: string) => void;
  /** Shown while nothing is chosen. Defaults to "Selecciona…". */
  placeholder?: string;
  /** Adds a hidden input so the value posts with a form. */
  name?: string;
  id?: string;
  disabled?: boolean;
  invalid?: boolean;
  /** `field` looks like an Input; `ghost` is a word and a chevron for a toolbar. */
  variant?: "field" | "ghost";
  /** Documentation only: render with the list open. */
  defaultOpen?: boolean;
  className?: string;
  "aria-label"?: string;
  "aria-describedby"?: string;
}
export declare function Select(props: SelectProps): React.ReactElement;

export interface CheckboxProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, "type"> {
  label: React.ReactNode;
  description?: React.ReactNode;
}
export declare function Checkbox(props: CheckboxProps): React.ReactElement;

export interface SwitchProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, "type"> {
  label: React.ReactNode;
  description?: React.ReactNode;
}
export declare function Switch(props: SwitchProps): React.ReactElement;

export interface FieldProps {
  label: React.ReactNode;
  hint?: React.ReactNode;
  /** Replaces the hint and marks the control invalid. */
  error?: React.ReactNode;
  required?: boolean;
  className?: string;
  /** One control: Input, Textarea or Select. */
  children: React.ReactElement;
}
export declare function Field(props: FieldProps): React.ReactElement;

export interface CardProps extends Omit<React.HTMLAttributes<HTMLElement>, "title"> {
  title?: React.ReactNode;
  description?: React.ReactNode;
  /** A node at the right of the header, such as a Badge. */
  action?: React.ReactNode;
  footer?: React.ReactNode;
}
export declare function Card(props: CardProps): React.ReactElement;

export interface AlertProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "title"> {
  tone?: "primary" | "success" | "warning" | "destructive";
  title?: React.ReactNode;
  action?: React.ReactNode;
}
export declare function Alert(props: AlertProps): React.ReactElement;

export interface AvatarProps {
  name?: string;
  src?: string;
  kind?: "user" | "agent";
  size?: number;
  className?: string;
}
export declare function Avatar(props: AvatarProps): React.ReactElement;

export interface TabsProps {
  items: Array<{ value: string; label: React.ReactNode; icon?: string; content: React.ReactNode }>;
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  /** Accessible name of the tab list. */
  label?: string;
  className?: string;
}
export declare function Tabs(props: TabsProps): React.ReactElement;

export interface DialogProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  title: React.ReactNode;
  description?: React.ReactNode;
  footer?: React.ReactNode;
  size?: "sm" | "md" | "lg";
  /** Documentation only: render in the flow instead of as a modal. */
  inline?: boolean;
  /** The Shell: false while the dialog's work must finish first; Escape and Cerrar do nothing. */
  dismissible?: boolean;
  className?: string;
  children?: React.ReactNode;
}
export declare function Dialog(props: DialogProps): React.ReactElement;

export interface ProgressProps {
  value: number;
  max?: number;
  label?: string;
  tone?: "primary" | "signal" | "success" | "warning" | "destructive";
  className?: string;
}
export declare function Progress(props: ProgressProps): React.ReactElement;

export interface SkeletonProps { width?: string | number; height?: string | number; radius?: string | number; className?: string }
export declare function Skeleton(props: SkeletonProps): React.ReactElement;

export interface KbdProps { children: React.ReactNode }
export declare function Kbd(props: KbdProps): React.ReactElement;

/* ---------- AI Elements ---------- */

export interface ConversationProps extends React.HTMLAttributes<HTMLDivElement> {
  /** Accessible name of the transcript. Defaults to "Conversación". */
  label?: string;
}
export declare function Conversation(props: ConversationProps): React.ReactElement;

export interface ConversationEmptyStateProps {
  /** The Shell: `null` leaves the label out. */
  eyebrow?: React.ReactNode;
  /** Wrap the last word in <em> to set it in ink; the rest is grey. */
  title?: React.ReactNode;
  description?: React.ReactNode;
  className?: string;
  /** Usually Suggestions. */
  children?: React.ReactNode;
  /** The Shell: an id for the question, which makes it a focus target. */
  titleId?: string;
}
export declare function ConversationEmptyState(props: ConversationEmptyStateProps): React.ReactElement;

export type TurnState = "streaming" | "cancelled" | "failed" | "interrupted" | "completed";

export interface MessageProps extends React.HTMLAttributes<HTMLElement> {
  from: UIMessage["role"];
  /** Overrides "Tú" or "Asistente". */
  name?: string;
  /** The stored turn state. A badge shows for every state but `completed`. */
  state?: TurnState;
  /** Defaults to true for the assistant and false for the user. */
  avatar?: boolean;
}
export declare function Message(props: MessageProps): React.ReactElement;
export declare function MessageContent(props: React.HTMLAttributes<HTMLDivElement>): React.ReactElement;

export interface MessagePartsProps {
  message: UIMessage;
  status?: ChatStatus;
  /** Return an element to replace the default rendering of a tool part, or null to keep it. */
  renderTool?: (part: ToolUIPart | DynamicToolUIPart) => React.ReactNode;
  /** Renders `data-*` parts. Without it, `data-sources` becomes Sources and the rest render nothing. */
  renderData?: (part: { type: `data-${string}`; data: unknown }) => React.ReactNode;
  onApprove?: (part: ToolUIPart | DynamicToolUIPart) => void;
  onDeny?: (part: ToolUIPart | DynamicToolUIPart) => void;
}
export declare function MessageParts(props: MessagePartsProps): React.ReactElement;

export interface ResponseProps {
  /** Markdown text, complete or still streaming. */
  children: string;
  className?: string;
}
export declare function Response(props: ResponseProps): React.ReactElement;

export interface PromptInputProps {
  /** Straight from `useChat`. */
  status?: ChatStatus;
  value?: string;
  defaultValue?: string;
  onChange?: (value: string) => void;
  onSubmit?: (text: string) => void;
  onStop?: () => void;
  label?: string;
  placeholder?: string;
  maxLength?: number;
  rows?: number;
  /** One short live sentence, such as "Respuesta detenida." */
  notice?: React.ReactNode;
  /** Nodes at the left of the bar: a source picker, an attach button. */
  tools?: React.ReactNode;
  /** The Shell: shows Reintentar beside the notice. */
  onRetry?: () => void;
  /** The Shell: nothing can be sent, for example because the agent is off. Send stays reachable and aria-disabled. */
  disabled?: boolean;
  models?: Array<string | { value: string; label: string }>;
  model?: string;
  onModelChange?: (model: string) => void;
  className?: string;
}
export declare function PromptInput(props: PromptInputProps): React.ReactElement;

export interface SuggestionsProps {
  items: string[];
  onSelect?: (text: string) => void;
  label?: string;
  className?: string;
}
export declare function Suggestions(props: SuggestionsProps): React.ReactElement;

export interface ReasoningProps extends Disclosure {
  isStreaming?: boolean;
  /** Seconds of thinking, shown once the part has closed. */
  duration?: number;
  className?: string;
  children?: React.ReactNode;
}
export declare function Reasoning(props: ReasoningProps): React.ReactElement;

export interface ToolProps extends Disclosure {
  /** An AI SDK tool part. Its name, state, input, output and errorText are read from it. */
  part?: ToolUIPart | DynamicToolUIPart;
  name?: string;
  /** A human title instead of the code name. */
  title?: React.ReactNode;
  state?: "input-streaming" | "input-available" | "approval-requested" | "approval-responded" | "output-available" | "output-error" | "output-denied";
  input?: unknown;
  output?: unknown;
  errorText?: string;
  className?: string;
  /** Replaces the default rendering of the output. */
  children?: React.ReactNode;
}
export declare function Tool(props: ToolProps): React.ReactElement;

export interface ConfirmationProps {
  title: React.ReactNode;
  description?: React.ReactNode;
  /** Exactly what will change, as [term, value] pairs. */
  details?: Array<[string, React.ReactNode]>;
  state?: "approval-requested" | "approved" | "denied";
  approveLabel?: string;
  denyLabel?: string;
  onApprove?: () => void;
  onDeny?: () => void;
  className?: string;
}
export declare function Confirmation(props: ConfirmationProps): React.ReactElement;

export interface SourcesProps extends Disclosure {
  /** AI SDK `source-url` parts or the Shell's approved-source labels. */
  sources: Array<{ id?: string; sourceId?: string; title?: string; label?: string; url?: string }>;
  /** Sources that could not be read, as sentences. */
  failures?: string[];
  /** The Shell: each label becomes a button that opens the source in a dialog the caller owns. */
  onOpen?: (source: { id: string; label: string }) => void;
  /** The Shell: disables those buttons, for example while a draft is being created. */
  disabled?: boolean;
  className?: string;
}
export declare function Sources(props: SourcesProps): React.ReactElement;

export interface InlineCitationProps { index: number; title: string; excerpt?: string; url?: string }
export declare function InlineCitation(props: InlineCitationProps): React.ReactElement;

export interface CodeBlockProps {
  code: string;
  language?: string;
  filename?: string;
  onCopy?: (code: string) => void;
  className?: string;
}
export declare function CodeBlock(props: CodeBlockProps): React.ReactElement;

export interface ChainOfThoughtProps extends Disclosure {
  title?: React.ReactNode;
  steps: Array<{ label: string; description?: string; status?: "complete" | "active" | "pending" | "error"; icon?: string }>;
  className?: string;
}
export declare function ChainOfThought(props: ChainOfThoughtProps): React.ReactElement;

export interface LoaderProps { size?: number; label?: string; className?: string }
export declare function Loader(props: LoaderProps): React.ReactElement;
export interface ShimmerProps {
  children?: React.ReactNode;
  /** A live region by default. The Shell passes false, because the composer's notice already announces the reply. */
  live?: boolean;
  className?: string;
}
export declare function Shimmer(props: ShimmerProps): React.ReactElement;

export interface ActionsProps { label?: string; className?: string; children: React.ReactNode }
export declare function Actions(props: ActionsProps): React.ReactElement;
export interface ActionProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  icon: string;
  /** Tooltip and accessible name, in Spanish. */
  label: string;
  pressed?: boolean;
}
export declare function Action(props: ActionProps): React.ReactElement;

export interface ArtifactProps {
  title: React.ReactNode;
  description?: React.ReactNode;
  badge?: React.ReactNode;
  actions?: React.ReactNode;
  footer?: React.ReactNode;
  onClose?: () => void;
  className?: string;
  children?: React.ReactNode;
}
export declare function Artifact(props: ArtifactProps): React.ReactElement;

export interface ContextProps {
  /** Tokens used so far. */
  used: number;
  /** The model's context window. */
  max: number;
  className?: string;
}
export declare function Context(props: ContextProps): React.ReactElement;

/* ---------- Generative UI ---------- */

export type UiBlock =
  | ({ kind: "summary" } & Pick<SummaryBlockProps, "title" | "text">)
  | ({ kind: "checklist" } & Pick<ChecklistBlockProps, "title" | "items">)
  | ({ kind: "stat" } & Pick<StatBlockProps, "title" | "stats">)
  | ({ kind: "table" } & Pick<TableBlockProps, "title" | "columns" | "rows" | "caption">)
  | ({ kind: "chart" } & Pick<ChartBlockProps, "title" | "kind" | "data" | "unit">)
  | ({ kind: "steps" } & Pick<StepsBlockProps, "title" | "steps">)
  | ({ kind: "choice" } & Pick<ChoiceBlockProps, "title" | "text" | "options" | "multiple">);

export interface UiSurfaceProps {
  /** A payload already validated against the catalog schema. */
  surface: { version: number; blocks: UiBlock[] } | null | undefined;
  checklistItem?: (text: string, index: number) => React.ReactNode;
  onChoice?: (block: UiBlock, ids: string[]) => void;
  className?: string;
}
export declare function UiSurface(props: UiSurfaceProps): React.ReactElement;

export interface SummaryBlockProps { title: string; text: string; className?: string }
export declare function SummaryBlock(props: SummaryBlockProps): React.ReactElement;

export interface ChecklistBlockProps {
  title: string;
  items: string[];
  /** Pass to make the rows checkboxes. Owned by the app's state, never by the model. */
  checked?: boolean[];
  onToggle?: (index: number, next: boolean) => void;
  renderItem?: (text: string, index: number) => React.ReactNode;
  className?: string;
}
export declare function ChecklistBlock(props: ChecklistBlockProps): React.ReactElement;

export interface StatBlockProps {
  title: string;
  stats: Array<{ label: string; value: string; delta?: string; trend?: "up" | "down" | "flat" }>;
  className?: string;
}
export declare function StatBlock(props: StatBlockProps): React.ReactElement;

export interface TableBlockProps { title: string; columns: string[]; rows: string[][]; caption?: string; className?: string }
export declare function TableBlock(props: TableBlockProps): React.ReactElement;

export interface ChartBlockProps {
  title: string;
  kind?: "bar" | "line";
  data: Array<{ label: string; value: number }>;
  unit?: string;
  className?: string;
}
export declare function ChartBlock(props: ChartBlockProps): React.ReactElement;

export interface StepsBlockProps {
  title: string;
  steps: Array<{ title: string; text?: string; status: "done" | "current" | "todo" }>;
  className?: string;
}
export declare function StepsBlock(props: StepsBlockProps): React.ReactElement;

export interface ChoiceBlockProps {
  title: string;
  text?: string;
  options: Array<{ id: string; label: string; description?: string }>;
  multiple?: boolean;
  submitLabel?: string;
  /** Ids already sent. Locks the block. */
  answered?: string[];
  onSubmit?: (ids: string[]) => void;
  className?: string;
}
export declare function ChoiceBlock(props: ChoiceBlockProps): React.ReactElement;

/* ---------- Shell ---------- */

export interface AppCardProps {
  name: string;
  description?: React.ReactNode;
  visibility?: "private" | "shared" | "blueprint";
  /** The app has effective source requirements, possibly inherited, so it cannot be shared. */
  sourced?: boolean;
  updated?: string;
  href?: string;
  actions?: React.ReactNode;
  className?: string;
}
export declare function AppCard(props: AppCardProps): React.ReactElement;

type RailItem = { id: string; title: string; href?: string };
export interface RailProps {
  workspace?: string;
  /** Shell: replaces the workspace's name, for a person in more than one. */
  workspacePicker?: React.ReactNode;
  /** Shell: the preset's logo, in place of the workspace's initial. */
  logo?: string;
  /** Shell: leave undefined until the list loads; an empty array says "Aún no tienes …". */
  chats?: RailItem[];
  apps?: RailItem[];
  /** Shell: the app list. The Apps heading links to it. */
  appsHref?: string;
  appsCurrent?: boolean;
  /** Shell: adds a Crear app button beside the Apps heading. */
  onCreateApp?: () => void;
  /** Id of the chat or app on screen. */
  current?: string;
  onNew?: () => void;
  onSelect?: (item: RailItem, kind: "chat" | "app") => void;
  /** Shown as a key hint on Nuevo chat. Defaults to "⌘K"; pass "" to hide it. */
  shortcut?: string;
  footer?: React.ReactNode;
  className?: string;
}
export declare function Rail(props: RailProps): React.ReactElement;

export interface ShellFrameProps {
  /** A Rail. */
  rail?: React.ReactNode;
  /** The name of the open chat or app. */
  title: React.ReactNode;
  /** Badges beside the title. */
  meta?: React.ReactNode;
  /** Buttons at the end of the bar. */
  actions?: React.ReactNode;
  /** Shell: whether the rail is open at 720px and below. */
  railOpen?: boolean;
  onRailOpenChange?: (open: boolean) => void;
  className?: string;
  children?: React.ReactNode;
}
export declare function ShellFrame(props: ShellFrameProps): React.ReactElement;

export interface TurnBadgeProps { state: TurnState; className?: string }
export declare function TurnBadge(props: TurnBadgeProps): React.ReactElement;

export interface ThemeSettingsProps {
  presets: Array<{ id: string; name: string; swatches?: string[] }>;
  preset: string;
  mode?: "light" | "dark" | "system";
  onChange?: (selection: { preset: string; mode: "light" | "dark" | "system" }) => void;
  className?: string;
}
export declare function ThemeSettings(props: ThemeSettingsProps): React.ReactElement;
