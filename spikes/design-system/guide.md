ag-os is one place to work with agents, generative apps and artifacts, deployed in closed environments, personal or enterprise. The interface is the Shell: a chat with an agent, the apps that chat produces, and the ways to share both.

The default look is called **Precise**. It is ink on paper with one hue. Almost everything is neutral; a single blue, `signal`, marks where the agent is and what is selected. Hierarchy comes from size, weight and tight tracking in one typeface, and the system speaks in a second, quieter voice: small uppercase mono. Precise should feel exact and calm at a glance and reward a closer look.

## The four ideas

1. **Ink does the work.** The primary button, checked controls and the send button are ink (`primary`), not a brand colour. Emphasis is a darker tone or a heavier weight before it is ever a hue.
2. **One hue, spent on meaning.** `signal` appears on the agent's avatar, links, the focus ring, a selection, the active step, a draft badge and the first data series. If a screen has more than a few spots of it, remove some.
3. **Two voices.** People and the model speak in the sans, in sentence case. The system labels things in mono: who is speaking, what a number is, a column, a section of the rail.
4. **One panel, one float.** Content lives in a single inset panel on the paper. Inside it, things are flat and separated by hairlines. Only what needs the person now is lifted: the composer, and an action waiting for approval.

## How to re-theme

A Theme preset sets the colour roles in light and dark, two font stacks, a `scale` and a `radius`. Everything else follows.

- The nine roles the Shell already has are `background`, `foreground`, `card`, `muted-foreground`, `secondary`, `border`, `primary`, `primary-foreground` and `ring`. Precise adds two: `signal` and `signal-foreground`. A preset that omits them gets `primary` and `primary-foreground`, which is how the Andes themes here work.
- Ten roles are aliases (`popover` is `card`, `accent` is `secondary`, `sidebar` is `background`, `chart-1` is `signal`, the `*-foreground` partners). They exist so shadcn/ui and AI Elements components resolve unchanged. Never give an alias its own value.
- `muted`, `input`, `signal-soft`, the `code` set, the three status sets and `chart-3` to `chart-5` are derived per theme. A new preset may keep the status and chart defaults; it must supply `muted` (between `background` and `secondary`) and `input` (3:1 on `background` and `card`).
- Components read tokens only. If you are about to write a hex value, a pixel radius or a font name in a component, add or reuse a token.
- A preset must pass before it ships: `foreground` and `muted-foreground` at 4.5:1 on `background`, `card`, `secondary` and `muted`; `signal` at 4.5:1 on the same four, since it is also link text; each `*-foreground` at 4.5:1 on its fill; `ring` and `input` at 3:1 on `background` and `card`.
- To make ag-os someone's own, change `signal` first. One value re-brands the product without touching its calm.

The four themes are two presets in two modes: ag-os (Precise) and Andes, the second preset in the repository, kept to show the same components under other values. Andes also changes fonts and radius in the product; those are not per-theme here.

## Content

The interface is written in Spanish. Component, token, theme and product names stay in English.

- Address the person as **tú**, plainly: "¿En qué puedo ayudarte?", "Revisa la lista antes de crear la app."
- Sentence case everywhere, including buttons and titles: "Nuevo chat", "Volver a tus apps". Labels in the system voice are written in sentence case too; the uppercase is applied by CSS.
- Buttons are a verb, or a verb and its object: "Enviar", "Detener", "Crear app", "Cancelar borrador". A destructive button names what it destroys.
- Errors say what did not happen, without blame or apology, and end with a full stop: "No se pudo crear el chat." Offer "Reintentar" when retrying can help.
- Loading is a gerund with the ellipsis character: "Cargando apps…", "Generando respuesta…". Use "…", never three dots.
- Empty states are one sentence that starts with "Aún no": "Aún no tienes chats."
- State limits before the person hits them: "Solo lectura. No se ha creado ninguna app.", "App privada. Las apps con datos de fuentes no se pueden compartir."
- Product nouns keep one meaning and one spelling: Workspace, Chat, App, Blueprint, Bundle stay in English; "fuente", "borrador", "copia", "tarea" are Spanish. The assistant is "Asistente", the person is "Tú".
- No emoji, no exclamation marks, no "por favor" in controls. Numbers use a space for thousands and a comma for decimals: "1 284", "2,4 días", "64 %".

## Colour

- The page and the rail are `background`, the paper. The content panel and everything raised inside it are `card`, edged with a 1px `border`.
- `foreground` is the ink. `primary` is the same ink used as a fill; text on it is `primary-foreground`. In the dark themes the two swap, so never write black or white.
- `signal` is the only hue. As a fill it carries `signal-foreground`; as text it is a link. `signal-soft` sits behind a selected option.
- `secondary` is the quiet fill: the user's message, hover, the current row, the track of a segmented control. `muted` is the recessed fill: tool payloads and tracks.
- `muted-foreground` is the second tone of ink, for labels, hints and the lead-in of a display title.
- Code sits on `code` in every theme, with `code-foreground` text: an ink block in light, a deeper one in dark.
- Status is `success`, `warning` and `destructive`. Surfaces stay neutral; the tone shows as a dot, an icon or a small tinted tile, always next to a word. `success` is a blue-leaning teal so it is told from `destructive` by more than red against green. `warning` means an agent is waiting for a person, which is the common case here, not that something broke.
- Field edges use `input`, not `border`. `border` separates; `input` marks something you can type in or toggle.
- Charts draw the first series in `chart-1` (`signal`) and a second in `chart-2` (ink). Label marks directly.

## Type

Two families, both carried as files so a closed installation never fetches a font: Instrument Sans (`font-sans`, `font-heading`) and Geist Mono (`font-mono`), each under the SIL Open Font License.

- There are two sizes of text on purpose. `text-body` (1rem / 1.6) is for reading: messages and what the model writes. `text-ui` (0.875rem, weight 500) is for operating: buttons, fields, rows, tabs. The interface is denser than the conversation it frames.
- `text-display` is for the one question on an empty chat, in weight 500 with very tight tracking, set in two tones: grey for the lead-in, ink for the last word. There is no bold or italic display emphasis.
- `text-figure` is a headline number: the same tight tracking, tabular figures.
- `text-title` names a dialog or the open chat. `text-heading` titles a card or block.
- `text-label` is the system voice: 10.5px mono, uppercase, tracked out, in `muted-foreground`. Use it for who is speaking, section names, stat names and column headers. Never for a sentence, and never in ink.
- `text-code` is for code, tool names, payloads, binding names such as `env.NOTES`, and shortcuts.
- Weights are 400, 500 and 600. Nothing is 700. Lines of prose stop at about 68 characters.

## Space, shape and depth

- Spacing is a 4px scale from `space-1` to `space-8`. Blocks are padded `space-4` and separated by `space-3`; turns are `space-6` apart.
- Radius grows with the size of the thing: `radius-sm` for chips and checkboxes, `radius` for buttons and fields, `radius-lg` for cards and blocks, `radius-xl` for the panel and whatever floats. `radius-full` is only for things that are round by nature. A preset changes `radius`, and the others should scale with it.
- The user's message has three `radius-xl` corners and one nearly square, pointing at its author. It is the only asymmetric shape.
- A person's avatar is a circle; an agent's is a rounded square. Shape tells them apart before colour does.
- Hairlines, not boxes. Inside the panel, separate with a 1px `border` or with space. The agent's trace (reasoning, tool calls, steps) has no boxes at all: each item is a line, and what it expands to hangs from a vertical hairline.
- Two shadows. `shadow-float` lifts the composer and a pending confirmation. `shadow-overlay` is for dialogs and popovers. Nothing else casts one.
- Focus is a solid 2px `ring` with a 2px offset on every interactive element.
- Motion is small and functional: 150ms on hover and toggles, a pulsing dot while something is live, a shimmer on text while the model writes. All of it stops under `prefers-reduced-motion`, and no state depends on it.

## Layout

- The Shell is `ShellFrame`: a 14.5rem rail on the paper and one inset panel. The chat column inside the panel is 46rem wide.
- With a draft open, a second panel (`Artifact`) sits beside the chat. At 900px and below it replaces the chat instead.
- At 720px and below the rail hides behind a toggle, the panel takes the full width and dialogs dock to the bottom edge.
- The composer stays at the bottom of the chat column.
- Nothing scrolls sideways at the page level. Tables and code scroll inside their own box.

## Icons and logos

- Icons are Lucide (v0.544.0, ISC), drawn with a 1.75 stroke in the current text colour through `AgOS.Icon`. The bundle carries the 48 the components use; add more from the same set by name.
- Precise uses few icons. Rows in the rail, tool calls and sources have none; a label does the job. Reach for an icon when it replaces a word on a small button, not to decorate one.
- An icon alone needs a Spanish `aria-label` on its button.
- The suggested mark is in `logos/`. The spark from the ag-os mark also stands for the agent in `Avatar`.
- No emoji and no illustration. An empty state is a question and a short list.

## Components

The prototype's components are in `src/`, styled by `src/components.css`, and exposed as `window.AgOS` in the gallery. `catalog.mjs` holds the guideline and a preview for each.

- **Primitives**: `Button`, `Badge`, `Status`, `Icon`, `Input`, `Textarea`, `Select`, `Checkbox`, `Switch`, `Field`, `Card`, `Alert`, `Avatar`, `Tabs`, `Dialog`, `Progress`, `Skeleton`, `Kbd`. They follow shadcn/ui's roles and variant names. Text fields, checkboxes and dialogs are native elements; `Select` draws its own list, because the browser's menu cannot take the system's type, radius or shadow.
- **AI Elements**: `Conversation`, `ConversationEmptyState`, `Message`, `Response`, `PromptInput`, `Suggestions`, `Reasoning`, `Tool`, `Confirmation`, `Sources`, `InlineCitation`, `CodeBlock`, `ChainOfThought`, `Loader`, `Actions`, `Artifact`, `Context`. They keep AI Elements' names and anatomy and take the AI SDK's own shapes: `status` from `useChat`, a `UIMessage`'s `parts`, a `ToolUIPart`.
- **Generative UI**: `UiSurface` and its blocks, `SummaryBlock`, `ChecklistBlock`, `StatBlock`, `TableBlock`, `ChartBlock`, `StepsBlock`, `ChoiceBlock`.
- **Shell**: `ShellFrame`, `Rail`, `AppCard`, `TurnBadge`, `ThemeSettings`.
- **Pages**: `ChatWorkspace` shows them composed. Start there.

Rules that hold across them:

- Render a message with `Message` and `MessageParts`; do not switch on part types yourself unless you pass `renderTool` or `renderData`.
- Drive the composer from `useChat`'s `status`. `submitted` and `streaming` both mean busy.
- A tool call is a `Tool`. A tool call that waits for a person is a `Confirmation`. A tool call that returns a UiSurface is a `UiSurface`.
- The model's text goes through `Response`, which turns Markdown into elements and leaves everything else as text. The user's text is never parsed.
- What a model generates goes through `UiSurface` and nothing else. The catalog accepts words and numbers; markup, styles, URLs and actions cannot come from a model. `summary` and `checklist` are catalog version 1. `stat`, `table`, `chart`, `steps` and `choice` are drawn here and are not yet in the catalog schema: add them there, with bounds, before a model may emit them.
- One ink button per surface. Sharing, creating an app and approving an action each get a sentence that says what will and will not happen.

## What changes in the product

Precise is a proposal on top of the Shell as it is today. Adopting it means:

- A new `ag-os` preset: these colour values, `radius` 0.5625, and two bundled fonts instead of `system-ui`.
- A preset schema that accepts `signal` and `signalForeground`, optional, falling back to `primary`.
- A logo in the new `signal` blue. `logos/ag-os-precise.svg` is the current mark with only its tile colour changed, as a suggestion.
- Lucide as the icon set. The Shell has none today.
- The layout moving from a header over a bordered rail to the rail on the paper and an inset panel.
- The five proposed UiSurface blocks going through the catalog schema and a decision record before use.
