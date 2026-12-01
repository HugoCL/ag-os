// The component catalogue. One entry per component:
//   [name, group, height, stack, guideline (Markdown), preview (JSX), options]
// `height` and `options` size the card in the published reference; build.mjs ignores them.
// In a preview, `A` is the component namespace and `render(element)` mounts into the card.
const P = "Primitives";
const AI = "AI Elements";
const G = "Generative UI";
const S = "Shell";

const chatDemo = `const rail = <A.Rail workspace="Personal" current="c2" onSelect={()=>{}} chats={[{id:"c1",title:"Ideas para el informe trimestral"},{id:"c2",title:"Lista para la mudanza"},{id:"c3",title:"Resumen de la reunión de operaciones"}]} apps={[{id:"a1",title:"Inventario de bodega"},{id:"a2",title:"Seguimiento de pedidos"}]} footer={<A.Button variant="ghost" size="sm" icon="settings">Configuración</A.Button>} />;`;

export const components = [
  [
    "Button", P, 150, false,
    `The one way to trigger something. Pass a label as children, plus \`variant\`, \`size\`, an optional Lucide \`icon\` name and \`loading\`.

- \`default\` is the single primary action of a view: Crear app, Aprobar. It is ink, not a colour, and there is one per surface.
- \`outline\` is the everyday button. \`secondary\` marks a selected or toggled state. \`ghost\` is for toolbars and icon buttons and stays grey until hovered.
- \`destructive\` is red text on \`card\` and fills only on hover, so a dangerous action never shouts from a resting page. Its label names the thing: "Eliminar app", never "Sí".
- \`link\` is the only button in \`signal\`.
- An icon-only button (\`size="icon"\`) needs an \`aria-label\` in Spanish.
- To block a submit without hiding why, set \`aria-disabled\` and keep the button focusable. Use \`disabled\` only while a request is in flight.`,
    `render(<>
  <A.Button>Crear app</A.Button>
  <A.Button variant="outline">Reintentar</A.Button>
  <A.Button variant="secondary" icon="book-open">Fuentes (2)</A.Button>
  <A.Button variant="ghost" icon="share-2">Compartir</A.Button>
  <A.Button variant="destructive" icon="trash-2">Eliminar app</A.Button>
  <A.Button variant="link">Volver a tus apps</A.Button>
  <A.Button size="sm" variant="outline">Pequeño</A.Button>
  <A.Button size="lg">Grande</A.Button>
  <A.Button size="icon" variant="outline" aria-label="Configuración"><A.Icon name="settings" /></A.Button>
  <A.Button loading disabled>Creando…</A.Button>
  <A.Button aria-disabled="true">Crear app</A.Button>
</>);`,
  ],
  [
    "Badge", P, 72, false,
    `A word or two of state beside a title. Pass the word as children and a \`tone\`: \`neutral\`, \`primary\`, \`success\`, \`warning\`, \`destructive\` or \`signal\`.

- The text stays ink. Tone shows as a small dot, or as the \`icon\` you pass, so the meaning never rests on colour alone and a row of badges stays calm.
- \`neutral\` is for facts that are not good or bad: "Privada", "Solo lectura".
- \`signal\` is the one filled badge. Use it for the thing the agent just made: "Borrador", "Nuevo". One per view.
- Never a button. If it does something, it is a \`Button\` with \`size="sm"\`.`,
    `render(<>
  <A.Badge icon="lock">Privada</A.Badge>
  <A.Badge tone="primary" icon="users">Compartida</A.Badge>
  <A.Badge tone="success">Cuenta vinculada</A.Badge>
  <A.Badge tone="warning">Espera aprobación</A.Badge>
  <A.Badge tone="destructive">Acceso denegado</A.Badge>
  <A.Badge tone="signal">Borrador</A.Badge>
</>);`,
  ],
  [
    "Status", P, 64, false,
    `A dot and a word with no box: the quietest way to say where something stands. Pass the word as children, a \`tone\`, and \`live\` while it is still happening.

- Use it inside a row that already has an edge, such as a tool call or a table cell. Where the state stands alone beside a title, use \`Badge\`.
- \`live\` pulses the dot. It stops under \`prefers-reduced-motion\`; the word carries the state either way.`,
    `render(<div style={{display:"flex",gap:20,flexWrap:"wrap"}}>
  <A.Status tone="primary" live>En curso</A.Status>
  <A.Status tone="success">Completada</A.Status>
  <A.Status tone="warning">Espera aprobación</A.Status>
  <A.Status tone="destructive">Error</A.Status>
  <A.Status>Denegada</A.Status>
</div>);`,
  ],
  [
    "Icon", P, 190, false,
    `A Lucide icon by name, drawn in the current text colour with a 1.75 stroke. Pass \`name\` and optionally \`size\` (16 by default) and \`label\`.

- Without \`label\` the icon is hidden from assistive tech, which is right when a word sits next to it. Give it a Spanish \`label\` only when it stands alone.
- The bundle carries the subset shown here (\`AgOS.Icon.names\`). To add one, copy its inner markup from Lucide into \`src/icons.js\`; never draw a look-alike.
- Sizes: 12 in a badge, 14 in dense rows, 16 beside text.
- Precise uses few icons. A label in the system voice usually does the job better than a pictogram.`,
    `render(<div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(8.5rem,1fr))",gap:"8px 12px",width:"100%"}}>
  {A.Icon.names.map(n => <span key={n} style={{display:"flex",alignItems:"center",gap:8,font:"400 .75rem/1.4 var(--font-mono)",color:"var(--muted-foreground)"}}><A.Icon name={n} style={{color:"var(--foreground)"}} />{n}</span>)}
</div>);`,
  ],
  [
    "Input", P, 130, false,
    `A single-line text field. Pass any native \`<input>\` prop; set \`invalid\` to mark an error.

- Always inside a \`Field\`, which gives it a visible label. A placeholder is an example, never the label.
- Its edge is \`input\`, not \`border\`, so the boundary of the control holds 3:1 on \`card\` and \`background\`. It darkens to ink on hover.`,
    `render(<div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:16,width:"100%"}}>
  <A.Field label="Correo de la persona" hint="Debe pertenecer a tu organización."><A.Input type="email" placeholder="nombre@empresa.com" /></A.Field>
  <A.Field label="Nombre de la app" error="Ya tienes una app con este nombre."><A.Input defaultValue="Lista para la mudanza" /></A.Field>
</div>);`,
  ],
  [
    "Textarea", P, 140, true,
    `A multi-line text field with the same edge and states as \`Input\`. Pass native \`<textarea>\` props, \`rows\` and \`invalid\`.

- For the chat composer use \`PromptInput\`, which adds submit, stop and the toolbar.
- Resizes vertically only.`,
    `render(<A.Field label="Instrucciones para el agente" hint="Se aplican a todos los chats de este workspace."><A.Textarea rows={3} defaultValue="Responde en español y cita las fuentes aprobadas." /></A.Field>);`,
  ],
  [
    "Select", P, 330, false,
    `One choice from a list, drawn by the system: a trigger and a popover of options, never the browser's own menu. Pass \`options\` as strings or \`{value, label, description?, disabled?}\`, \`value\`/\`onValueChange\` or \`defaultValue\`, and optionally \`placeholder\`, \`name\` (for a form) and \`variant\`.

- The list is a \`popover\` with \`radius-lg\` and \`shadow-overlay\`. The row under the pointer or the keyboard is \`accent\`; the chosen one is semibold with a check. It opens upward when there is no room below.
- Full keyboard: arrows, Home and End move; Enter or Space choose; Escape closes; typing jumps to a match. Focus stays on the trigger, which is a \`combobox\` pointing at a \`listbox\`.
- \`onValueChange\` fires only when the value changes. Confirming the option already chosen closes the list and fires nothing, so a caller can key work to the value, such as a request ID that a retry must reuse.
- \`variant="field"\` (default) looks like an \`Input\` and belongs in a \`Field\`. \`variant="ghost"\` is a word and a chevron for a toolbar, as in the composer's model picker; give it an \`aria-label\`.
- A \`description\` under an option is for telling similar choices apart, not for help text.
- Two or three exclusive options read better as a segmented control (\`ThemeSettings\` shows the pattern). More than about twelve wants a search field, which this is not.`,
    `render(<div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:16,width:"100%",alignItems:"start"}}>
  <A.Field label="Workspace"><A.Select defaultOpen defaultValue="ops" options={[{value:"personal",label:"Personal",description:"Solo tú"},{value:"ops",label:"Operaciones",description:"12 personas"},{value:"fin",label:"Finanzas",description:"5 personas"},{value:"legal",label:"Legal",description:"Sin acceso",disabled:true}]} /></A.Field>
  <div style={{display:"grid",gap:16}}>
    <A.Field label="Proveedor de inicio de sesión" hint="Para esta app publicada."><A.Select placeholder="Elige un proveedor…" options={[{value:"main",label:"Principal"},{value:"alt",label:"Proveedor no disponible",disabled:true}]} /></A.Field>
    <div><A.Select variant="ghost" aria-label="Modelo" defaultValue="default" options={[{value:"default",label:"Modelo del workspace"},{value:"fast",label:"Rápido"}]} /></div>
  </div>
</div>);`,
  ],
  [
    "Checkbox", P, 110, true,
    `A labelled checkbox. Pass \`label\`, an optional \`description\` and native checkbox props.

- Checked is ink. The whole row is the target. Write the label as the thing that becomes true when checked.`,
    `render(<>
  <A.Checkbox label="Copiar estas filas a mi app privada" description="Solo estas filas se copiarán." defaultChecked />
  <A.Checkbox label="Incluir mensajes del asistente" />
</>);`,
  ],
  [
    "Switch", P, 110, true,
    `A setting that applies the moment it flips. Pass \`label\`, an optional \`description\` and native checkbox props; it renders \`role="switch"\`.

- Use a \`Checkbox\` instead when the change waits for a submit button.`,
    `render(<>
  <A.Switch label="Permitir herramientas del modelo" description="El agente podrá proponer vistas generadas." defaultChecked />
  <A.Switch label="Compartir como Blueprint" />
</>);`,
  ],
  [
    "Field", P, 150, true,
    `Label, hint and error around one control. Pass \`label\`, optional \`hint\`, \`error\`, \`required\`, and one control as the child.

- It wires \`id\`, \`aria-describedby\` and \`invalid\` into the child, so do not set them yourself.
- An error replaces the hint, says what is wrong and how to fix it, and carries an icon so it does not rely on red.`,
    `render(<>
  <A.Field label="Nombre" required hint="Así aparecerá en tu lista de apps."><A.Input defaultValue="Inventario de bodega" /></A.Field>
  <A.Field label="Enlace del snapshot" error="No se pudo crear el enlace. Inténtalo de nuevo."><A.Input defaultValue="" /></A.Field>
</>);`,
  ],
  [
    "Card", P, 190, true,
    `A hairline surface that groups one subject. Pass \`title\`, optional \`description\`, an \`action\` node for the header, \`footer\` for buttons, and the body as children.

- Flat by rule: a \`border\` hairline on \`card\`, no shadow. Shadows are for the composer and for things waiting on a person.
- Do not nest cards. Inside a card, separate with spacing or a hairline.`,
    `render(<A.Card title="Acceso a la app" description="Quién puede abrir esta app publicada." action={<A.Badge tone="success">Cuenta vinculada</A.Badge>} footer={<><A.Button variant="outline">Desvincular</A.Button><A.Button>Abrir app</A.Button></>}>
  Las personas de tu organización inician sesión con el proveedor principal.
</A.Card>);`,
  ],
  [
    "Alert", P, 300, true,
    `A message about the state of the page, in the flow. Pass \`tone\` (\`primary\`, \`success\`, \`warning\`, \`destructive\`), \`title\`, body as children and an optional \`action\`.

- The surface stays neutral; only a small tinted icon tile carries the tone. A page with three alerts should not look like a traffic light.
- Each tone has its own icon, so the meaning survives without colour. \`destructive\` announces itself as \`role="alert"\`; the rest are \`role="status"\`.
- Say what happened and what the person can do. "No se pudo crear la app." plus a Reintentar action beats an apology.`,
    `render(<>
  <A.Alert title="Solo lectura">No se ha creado ninguna app.</A.Alert>
  <A.Alert tone="success" title="Cuenta vinculada." />
  <A.Alert tone="warning" title="Este chat usó fuentes externas">No se puede compartir ni crear una app a partir de él.</A.Alert>
  <A.Alert tone="destructive" title="No se pudo generar la respuesta." action={<A.Button size="sm" variant="outline">Reintentar</A.Button>} />
</>);`,
  ],
  [
    "Avatar", P, 76, false,
    `Who is speaking. Pass \`name\` for initials, or \`src\` for a picture, and \`kind\`: \`user\` or \`agent\`.

- A person is a circle. An agent is a rounded square in \`signal\` with the ag-os spark. The shape tells them apart before the colour does.
- This is the main place \`signal\` appears in a conversation. Do not give an agent a face or a mascot.`,
    `render(<>
  <A.Avatar name="Hugo Castro" />
  <A.Avatar name="Ana" size={40} />
  <A.Avatar kind="agent" name="Asistente" size={20} />
  <A.Avatar kind="agent" name="Asistente" />
  <A.Avatar kind="agent" name="Asistente" size={40} />
  <A.Avatar />
</>);`,
  ],
  [
    "Tabs", P, 150, true,
    `Two to five sibling views of the same subject, as a segmented control. Pass \`items\` as \`{value, label, icon?, content}\`, plus \`value\`/\`onValueChange\` or \`defaultValue\`, and a \`label\` for the list.

- The selected segment lifts onto \`card\`; the track is \`secondary\`.
- Arrow keys move between tabs. The panel is focusable so keyboard users can reach its text.
- Not navigation: a tab never changes the URL's subject. The rail does that.`,
    `render(<A.Tabs label="Vista de la app" items={[
  {value:"preview",label:"Vista previa",content:<p style={{margin:0}}>Revisa la lista antes de crear la app.</p>},
  {value:"spec",label:"Especificación",content:<p style={{margin:0}}>AppSpec validado por el kernel.</p>},
  {value:"access",label:"Acceso",content:<p style={{margin:0}}>App privada.</p>},
]} />);`,
  ],
  [
    "Dialog", P, 330, false,
    `A modal on the native \`<dialog>\`. Pass \`open\`, \`onOpenChange\`, \`title\`, optional \`description\`, \`footer\` and the body as children. \`size\` is \`sm\` (settings), \`md\` (sources) or \`lg\` (sharing).

- The browser traps focus and closes on Escape; \`onOpenChange(false)\` fires either way.
- One decision per dialog. The primary action sits last in the footer and names the outcome.
- It takes \`radius-xl\` and \`shadow-overlay\`, like everything that sits above the page.
- \`inline\` renders it in the flow for documentation, as below. Product code never sets it.
- The Shell also takes \`dismissible\` (default true). Pass false while the dialog's work must finish first, such as a source preview on its way: Escape does nothing and Cerrar is \`aria-disabled\`.
- In the Shell's share dialogs the terms come before the recipient field, and the one ink button in the footer names the outcome: Crear enlace privado, then Copiar enlace once the link exists.`,
    `render(<A.Dialog inline size="lg" title="Compartir chat" description="Crea una copia de solo lectura para una persona de tu organización." footer={<><A.Button variant="outline">Cancelar</A.Button><A.Button>Crear enlace</A.Button></>}>
  <A.Field label="Correo de la persona"><A.Input type="email" placeholder="nombre@empresa.com" /></A.Field>
  <A.Alert title="La copia no se actualiza">Los mensajes nuevos no aparecerán en ella.</A.Alert>
</A.Dialog>);`,
  ],
  [
    "Progress", P, 130, true,
    `How far along a known amount of work is. Pass \`value\`, \`max\`, a \`label\` and optionally \`tone\` (\`primary\`, \`signal\`, \`success\`, \`warning\`, \`destructive\`).

- A 4px ink line with the percentage in mono. Only for work you can measure; a streaming turn shows \`Shimmer\` instead.`,
    `render(<>
  <A.Progress label="Compilando el Bundle" value={64} />
  <A.Progress label="Espacio del volumen de datos" value={92} tone="warning" />
</>);`,
  ],
  [
    "Skeleton", P, 110, true,
    `The shape of content that is on its way. Pass \`width\`, \`height\` and optionally \`radius\`.

- Match the size of what will replace it so nothing jumps. Pair it with a visible status line such as "Cargando apps…" for assistive tech; the skeleton itself is hidden.`,
    `render(<>
  <A.Skeleton width="40%" height="1.25rem" />
  <A.Skeleton />
  <A.Skeleton width="85%" />
  <p className="ag-hint" role="status">Cargando conversación…</p>
</>);`,
  ],
  [
    "Kbd", P, 72, false,
    `A key or shortcut, in mono. Pass the key as children.

- One \`Kbd\` per key. Join keys with a plain "+".`,
    `render(<p style={{margin:0,display:"flex",alignItems:"center",gap:6,flexWrap:"wrap"}} className="ag-muted"><A.Kbd>Enter</A.Kbd> para enviar · <A.Kbd>Shift</A.Kbd> + <A.Kbd>Enter</A.Kbd> para una línea nueva · <A.Kbd>⌘K</A.Kbd> nuevo chat</p>);`,
  ],

  /* ---------------- AI Elements ---------------- */
  [
    "Conversation", AI, 460, false,
    `The scrolling transcript of a Chat. Wrap your \`Message\`s in it; it sticks to the bottom while a reply streams and shows "Ir al final" once the person scrolls up.

- Give it a bounded height (it is \`flex: 1\` inside a column). One \`Conversation\` per chat view.
- In the Shell the page scrolls instead, so the composer can stay sticky: there \`Conversation\` is the transcript only, takes a \`ref\`, and the Shell follows the stream on the document. "Ir al final" is not built there yet.
- For a chat with no turns yet, render \`ConversationEmptyState\` instead.
- Turns are spaced \`space-6\` apart; do not add dividers between them.`,
    `const msgs = [
  {id:"1",role:"user",parts:[{type:"text",text:"Crea una app de lista para la mudanza"}]},
  {id:"2",role:"assistant",parts:[
    {type:"reasoning",text:"La persona quiere una lista. Propongo un resumen y las tareas."},
    {type:"tool-readSource",toolCallId:"t0",state:"output-available",input:{source:"inventario"},output:"20 filas"},
    {type:"text",text:"Preparé un borrador con **8 tareas** agrupadas por semana. Revisa la lista antes de crear la app."},
    {type:"tool-displayUi",toolCallId:"t1",state:"output-available",output:{version:1,blocks:[{kind:"checklist",title:"Semana 1",items:["Pedir cajas","Avisar al edificio","Contratar el camión"]}]}},
  ]},
  {id:"3",role:"user",parts:[{type:"text",text:"Agrega cambiar la dirección en el banco."}]},
];
render(<div style={{display:"flex",flexDirection:"column",height:420,width:"100%",maxWidth:"46rem"}}>
  <A.Conversation>
    {msgs.map(m => <A.Message key={m.id} from={m.role}><A.MessageParts message={m} /></A.Message>)}
    <A.Message from="assistant" state="streaming"><A.Shimmer>Generando respuesta…</A.Shimmer></A.Message>
  </A.Conversation>
</div>);`,
  ],
  [
    "ConversationEmptyState", AI, 380, true,
    `The first screen of a new chat: a label, one question in \`text-display\`, and a few ways to start. Pass \`eyebrow\`, \`title\`, \`description\` and \`Suggestions\` as children.

- The question is set in two tones. The lead-in is \`muted-foreground\`; wrap the word that matters in \`<em>\` and it turns ink. This replaces bold and italic as the display emphasis: one \`<em>\` per title, at its end.
- It is the only place \`text-display\` appears. Keep the question to one line on a desktop.
- When the chat starts an app, change the question, not the layout: "¿Qué app quieres <em>crear?</em>".
- In the Shell the bar's \`h1\` already names the chat, so the question is an \`h2\`. \`titleId\` gives it an id and makes it a focus target.
- The Shell's \`eyebrow={null}\` leaves the label out, for a title that already says where the person is, such as "Chat compartido" on a shared chat's sign-in screen.`,
    `render(<A.ConversationEmptyState description="Escribe una pregunta o empieza con una idea.">
  <A.Suggestions items={["Ayúdame a organizar mis ideas","Crea una app de lista para la mudanza","Explícame algo nuevo"]} />
</A.ConversationEmptyState>);`,
  ],
  [
    "Message", AI, 330, true,
    `One side of a Turn. Pass \`from\` (the AI SDK \`UIMessage["role"]\`), optionally \`name\`, the turn \`state\` and \`avatar\`; put \`MessageContent\`, \`MessageParts\` or any element inside.

- The user's message is a \`secondary\` bubble on the right, with one squared corner pointing at its author and no visible label (it is still announced as "Tú").
- The assistant has no bubble: it is the page speaking, at full width, under the agent's avatar and a label in the system voice.
- \`MessageParts\` takes a whole \`UIMessage\` and renders each part with the right element: \`text\` → \`Response\`, \`reasoning\` → \`Reasoning\`, \`tool-*\` → \`Tool\` or \`Confirmation\`, \`tool-displayUi\` → \`UiSurface\`, \`source-url\` and \`data-sources\` → \`Sources\`. Override with \`renderTool(part)\` and \`renderData(part)\`.
- Put \`Actions\` under an assistant message once its turn is completed, never while it streams.`,
    `render(<>
  <A.Message from="user"><A.MessageContent className="ag-plain">¿Cuántas tareas quedan pendientes esta semana?</A.MessageContent></A.Message>
  <A.Message from="assistant">
    <A.MessageContent><A.Response>{"Quedan **3 tareas** para esta semana. La más urgente es \`Contratar el camión\`."}</A.Response></A.MessageContent>
    <A.Actions><A.Action icon="copy" label="Copiar" /><A.Action icon="refresh-cw" label="Reintentar" /><A.Action icon="thumbs-up" label="Buena respuesta" /><A.Action icon="thumbs-down" label="Mala respuesta" /></A.Actions>
  </A.Message>
  <A.Message from="assistant" state="interrupted"><A.MessageContent className="ag-muted">Sin respuesta completa.</A.MessageContent></A.Message>
</>);`,
  ],
  [
    "Response", AI, 470, true,
    `The assistant's text, rendered from Markdown as it streams. Pass the text as children.

- Renders paragraphs, headings, lists, quotes, pipe tables, fenced code (as \`CodeBlock\`), inline code, bold, italic and \`http(s)\` links. Anything else, including HTML, stays literal text: nothing the model writes becomes markup.
- Set at reading size (\`text-body\`), larger than the interface around it. Links are \`signal\`; tables use the system voice for their headers and one ink rule.
- Safe mid-stream: an unclosed fence renders as code until the rest arrives.
- Never use it for the user's own message; that is plain, pre-wrapped text.`,
    `render(<A.Response>{"### Plan de la semana\\n\\nRevisé la lista y propongo **tres cambios**, según la [política de mudanzas](https://docs.empresa.com/mudanzas):\\n\\n1. Mover *Pedir cajas* al lunes.\\n2. Unir las dos tareas del banco.\\n3. Dejar el camión para el final.\\n\\n| Tarea | Día | Estado |\\n|---|---|---|\\n| Pedir cajas | Lunes | Pendiente |\\n| Avisar al edificio | Martes | Hecha |\\n\\n> El kernel guarda cada cambio en el registro de auditoría.\\n\\n\`\`\`ts\\nawait env.LISTA.put(\\"cajas\\", { done: false });\\n\`\`\`"}</A.Response>);`,
  ],
  [
    "PromptInput", AI, 330, true,
    `The composer. Pass \`status\` straight from \`useChat\`, \`onSubmit(text)\`, \`onStop\`, and either \`value\`/\`onChange\` or nothing for uncontrolled. Optional: \`placeholder\`, \`maxLength\` (2000), \`notice\`, \`tools\` (nodes at the left of the bar), and \`models\`, \`model\`, \`onModelChange\` for a model picker.

- It is the one element that always floats: \`radius-xl\`, \`shadow-float\`, and an edge that turns ink while you type.
- Send is a round ink button with an arrow. While \`status\` is \`submitted\` or \`streaming\` it becomes a square and calls \`onStop\`. With no text it is \`aria-disabled\`, not disabled, so it stays reachable. Both carry Spanish labels.
- Enter sends, Shift+Enter breaks the line, and IME composition is respected.
- \`notice\` is the live line for "Respuesta detenida." and similar. Keep it to one short sentence.
- The Shell also passes \`onRetry\` (Reintentar beside the notice; focus moves to the button that now says Detener) and \`disabled\` (sending is off, as for a disabled agent). Send and Detener are the same button, so focus never moves when it changes.`,
    `function Demo(){ const [s,setS]=React.useState("ready"); const [m,setM]=React.useState("default");
  return <>
    <A.PromptInput status={s} onSubmit={()=>setS("streaming")} onStop={()=>setS("ready")} models={[{value:"default",label:"Modelo del workspace"},{value:"fast",label:"Rápido"}]} model={m} onModelChange={setM}
      tools={<><A.Button variant="outline" size="sm">Fuentes (2)</A.Button><A.Button variant="ghost" size="icon" className="ag-btn-sm" aria-label="Adjuntar archivo"><A.Icon name="paperclip" /></A.Button></>} />
    <A.PromptInput status="streaming" placeholder="Describe tu app…" />
    <A.PromptInput status="error" defaultValue="Resume el informe de ventas" />
  </>; }
render(<Demo />);`,
  ],
  [
    "Suggestions", AI, 190, false,
    `Starter prompts as ruled rows. Pass \`items\` (strings) and \`onSelect(text)\`.

- Three or four, each a complete request in the person's voice: "Crea una app de lista para la mudanza".
- Rows under hairlines, not pills: they read as a short list of things to say. The arrow moves and turns \`signal\` on hover.
- Only in the empty state. Once a chat has a turn they are gone.`,
    `render(<A.Suggestions items={["Ayúdame a organizar mis ideas","Explícame algo nuevo","Dame ideas para empezar","Crea una app de lista para la mudanza"]} />);`,
  ],
  [
    "Reasoning", AI, 200, true,
    `The model's thinking, folded away. Pass the text as children, \`isStreaming\` while the \`reasoning\` part is open, and \`duration\` in seconds once it closes.

- Open while it streams, closed afterwards. The person can reopen it.
- It is part of the agent's trace: a quiet line of \`text-small\`, and when open its text hangs from a hairline. No box.
- In the Shell, \`defaultOpen\` follows the part until the person opens or closes the line, so it folds when the part ends. The server does not send reasoning to the browser yet, so the Shell never shows one.`,
    `render(<>
  <A.Reasoning isStreaming>{"La persona pide una lista para una mudanza. Reviso si hay fuentes aprobadas…"}</A.Reasoning>
  <A.Reasoning duration={4}>{"Agrupé las tareas por semana."}</A.Reasoning>
</>);`,
  ],
  [
    "Tool", AI, 400, true,
    `One tool call, as a line in the agent's trace. Pass the AI SDK \`part\` (a \`ToolUIPart\` or \`dynamic-tool\` part) and it reads the name, \`state\`, \`input\`, \`output\` and \`errorText\`; or pass those as props. Children replace the default output.

- Collapsed, it is one line: the tool's code name in mono and a \`Status\` in Spanish (Preparando, En curso, Espera aprobación, Completada, Error, Denegada). No box, so six calls in a row stay readable.
- Open, its input and output hang from a hairline, in mono on \`muted\`. Closed by default, open on error.
- Pass \`title\` to show a human name instead of the code name.
- A call that waits for a person is not a \`Tool\`; render \`Confirmation\`.
- In the Shell it shows the part's name and state, never its \`input\`, \`output\` or \`errorText\` as they are. Only a tool on the Shell's allow-list shows detail: the fields its schema validates, once the call completed (\`proposeApp\`: title and items). A failed call says "La herramienta no pudo terminar." and opens; an open line with no detail says "Sin detalles todavía." or "Sin detalles que mostrar.". In the Shell, \`renderTool\` returning \`undefined\` keeps this line and \`null\` draws nothing.`,
    `render(<>
  <A.Tool part={{type:"tool-readSource",toolCallId:"a",state:"input-available",input:{source:"inventario",rows:20}}} />
  <A.Tool defaultOpen part={{type:"tool-readSource",toolCallId:"b",state:"output-available",input:{source:"inventario",rows:2},output:"2 filas leídas de “Inventario de bodega”."}} />
  <A.Tool part={{type:"tool-displayUi",toolCallId:"c",state:"output-error",input:{version:2},errorText:"Versión de catálogo desconocida."}} />
</>);`,
  ],
  [
    "Confirmation", AI, 380, true,
    `An Action waiting for a person: a write the agent proposes and only a human can let through. Pass \`title\`, \`description\`, \`details\` as \`[term, value]\` pairs, \`state\` and \`onApprove\`/\`onDeny\`.

- While it waits it floats (\`shadow-float\`), the only thing in the transcript that does. That lift, plus a \`warning\` dot and "Acción pendiente" in the system voice, is how it asks for attention without a coloured panel.
- Once answered it settles flat and keeps the record: "Acción aprobada" or "Acción denegada".
- \`state\` follows the AI SDK tool states: \`approval-requested\`, then \`approved\` or \`denied\`.
- Say exactly what will change and where, in \`details\`. The person approves facts, not a summary.
- Aprobar is the primary button and comes last. Never pre-select it, never auto-approve on a timer.`,
    `render(<>
  <A.Confirmation title="Crear la app “Lista para la mudanza”" description="App privada en tu workspace. No se hará nada hasta que respondas." details={[["Workspace","Personal"],["Estado","8 tareas, sin datos de fuentes"],["Permisos","Un almacén clave-valor (LISTA)"]]} />
  <A.Confirmation state="approved" title="Agregar 3 tareas a “Lista para la mudanza”" />
  <A.Confirmation state="denied" title="Compartir el chat con ana@empresa.com" />
</>);`,
  ],
  [
    "Sources", AI, 190, true,
    `What a reply read. Pass \`sources\`: AI SDK \`source-url\` parts (\`{sourceId, url, title}\`) or the Shell's approved-source labels (\`{id, label}\`), and optionally \`failures\` (strings).

- A source with a \`url\` is a link that opens in a new tab; an Approved MCP source has no URL and is shown by its label.
- The number, in mono, matches the \`InlineCitation\` in the text.
- A source that could not be read goes in \`failures\`, not silently missing.
- The Shell passes approved-source labels only, with \`onOpen(source)\` (each label becomes a button that opens the source's excerpt in a dialog the Shell owns) and \`disabled\`. The line opens on its own when a source failed, and its label counts both: "1 fuente · 1 sin leer".`,
    `render(<>
  <A.Sources defaultOpen sources={[{id:"inv",label:"Inventario de bodega"},{sourceId:"s2",url:"https://docs.empresa.com/mudanzas",title:"Política de mudanzas"}]} failures={["No se pudo leer “Proveedores”."]} />
  <A.Sources sources={[{id:"a",label:"Inventario de bodega"}]} />
</>);`,
  ],
  [
    "InlineCitation", AI, 170, false,
    `A numbered marker inside a sentence that shows its source on hover or focus. Pass \`index\`, \`title\`, and optionally \`excerpt\` and \`url\`.

- Goes right after the claim it supports, before the full stop.
- Keyboard reachable: it is a button, the card appears on focus, and the marker turns \`signal\`.`,
    `render(<p style={{margin:"84px 0 0",maxWidth:"36rem",font:"400 1rem/1.6 var(--font-sans)"}}>Quedan doce cajas grandes en la bodega<A.InlineCitation index={1} title="Inventario de bodega" excerpt="Cajas grandes: 12 · Cinta: 4 rollos" /> y el edificio pide avisar con dos días de anticipación<A.InlineCitation index={2} title="Política de mudanzas" url="https://docs.empresa.com/mudanzas" />.</p>);`,
  ],
  [
    "CodeBlock", AI, 190, true,
    `Code with a name and a copy button. Pass \`code\`, and \`language\` or \`filename\`.

- Ink in every theme: the block is \`code\` with \`code-foreground\` text, so code reads as a different material from the prose around it, in light and in dark.
- Scrolls sideways, never wraps. No syntax colouring by default: it would add a second palette every preset must then keep legible.
- The button answers "Copiado" for a moment. \`onCopy(code)\` fires too.`,
    `render(<A.CodeBlock filename="app.ts" code={"export default {\\n  async fetch(request, env) {\\n    const lista = await env.LISTA.get(\\"tareas\\");\\n    return Response.json(lista ?? []);\\n  },\\n};"} />);`,
  ],
  [
    "ChainOfThought", AI, 280, true,
    `The steps an agent is taking, as a list that fills in. Pass \`steps\` as \`{label, description?, status}\` with status \`complete\`, \`active\`, \`pending\` or \`error\`, and optionally \`title\`.

- For multi-step agent work that takes long enough to wonder about. A single tool call is a \`Tool\`.
- Done steps are ink, the active one is \`signal\` and shimmers, pending ones are grey. Each state also has its own icon shape.
- Labels are verbs in the present: "Leyendo la fuente", "Validando el AppSpec".
- The header counts "2 de 4" so progress reads without opening it.`,
    `render(<A.ChainOfThought steps={[
  {label:"Leer la fuente “Inventario de bodega”",description:"20 filas",status:"complete"},
  {label:"Validar el AppSpec",status:"complete"},
  {label:"Compilando el Bundle",status:"active"},
  {label:"Crear la app",status:"pending"},
]} />);`,
  ],
  [
    "Loader", AI, 80, false,
    `Work with no known length. \`Loader\` is the spinner (pass \`size\` and a Spanish \`label\` for assistive tech); \`Shimmer\` is a line of text that glints while a reply is being written.

- \`Shimmer\` for the model ("Generando respuesta…", "Pensando…"), \`Loader\` for the system ("Cargando apps…").
- Both stand still under \`prefers-reduced-motion\`; the words carry the state.`,
    `render(<div style={{display:"flex",alignItems:"center",gap:16}}>
  <A.Loader label="Cargando apps…" /><span className="ag-muted">Cargando apps…</span>
  <A.Shimmer>Generando respuesta…</A.Shimmer>
</div>);`,
  ],
  [
    "Actions", AI, 76, false,
    `The row of quiet icon buttons under an assistant message. Put \`Action\`s inside, each with a Lucide \`icon\`, a Spanish \`label\` (it is the tooltip and the accessible name) and \`onClick\`; \`pressed\` marks a toggled one.

- Four at most: Copiar, Reintentar, and feedback. Anything rarer goes in a menu.
- Grey until hovered. Shown once the turn is completed.`,
    `render(<A.Actions><A.Action icon="copy" label="Copiar" /><A.Action icon="refresh-cw" label="Reintentar" /><A.Action icon="thumbs-up" label="Buena respuesta" pressed /><A.Action icon="thumbs-down" label="Mala respuesta" /><A.Action icon="share-2" label="Compartir" /></A.Actions>);`,
  ],
  [
    "Artifact", AI, 380, true,
    `A generated thing with its own title bar, beside or inside the chat: an AppDraft, a preview, a document. Pass \`title\`, optional \`description\` and \`badge\`, \`actions\` for the bar, \`footer\`, \`onClose\`, and the content as children. In the Shell, \`titleId\` makes the title a focus target, and the bar holds "Volver al chat" instead of \`onClose\`.

- This is the Shell's draft panel: a second inset panel next to the chat, with the same \`radius-xl\` and hairline. At 900px and below it replaces the chat, and "Volver al chat" returns to it.
- Mark what the agent just made with a \`signal\` badge: "Borrador".
- The footer holds the decision: "Crear app" primary, "Cancelar borrador" beside it.
- State the trust boundary in the description: "Solo lectura. No se ha creado ninguna app."`,
    `render(<A.Artifact title="Lista para la mudanza" badge={<A.Badge tone="signal">Borrador</A.Badge>} description="Solo lectura. No se ha creado ninguna app." onClose={()=>{}}
  actions={<A.Button variant="ghost" size="icon" aria-label="Copiar especificación"><A.Icon name="copy" /></A.Button>}
  footer={<><A.Button variant="outline">Cancelar borrador</A.Button><A.Button>Crear app</A.Button></>}>
  <A.UiSurface surface={{version:1,blocks:[{kind:"summary",title:"Resumen",text:"Una lista de tareas para organizar la mudanza, agrupada por semana."},{kind:"checklist",title:"Semana 1",items:["Pedir cajas","Avisar al edificio"]}]}} />
</A.Artifact>);`,
  ],
  [
    "Context", AI, 110, false,
    `How much of the model's context window the chat has used. Pass \`used\` and \`max\` in tokens (from the AI SDK's usage metadata).

- A ring, a percentage and the numbers, all in mono. It turns \`warning\` above 75 % and \`destructive\` above 90 %; the percentage is always written out.
- Lives in the composer's bar or the panel header, never in the transcript.`,
    `render(<div style={{display:"grid",gap:8}}><A.Context used={12480} max={200000} /><A.Context used={164000} max={200000} /><A.Context used={191000} max={200000} /></div>);`,
  ],

  /* ---------------- Generative UI ---------------- */
  [
    "UiSurface", G, 520, true,
    `Renders a UiSurface payload: the versioned, bounded list of blocks a model proposes through the \`displayUi\` tool. Pass the validated \`surface\` (\`{version, blocks}\`); optionally \`checklistItem(text, index)\` to draw each checklist row yourself and \`onChoice(block, ids)\` for a \`choice\` block. The Shell's UiSurface takes no \`checklistItem\`: its \`surface\` is a \`ModelSurface\` that only \`parseModelSurface\` returns, and a draft or a running app passes \`checklist\` instead (\`{title, items}\`, rows of \`{text, done}\`, at most 100), with \`onToggle(index, next)\` and \`disabled\` while a running app saves.

- Validate with the catalog schema (\`uiSurfaceSchema\`) before you render. The component trusts the shape it is given, and shows "No se pudo mostrar la vista generada." for a missing surface or an unknown \`kind\`.
- The model supplies words and numbers only. It cannot send markup, styles, URLs or actions, and every block draws with the Shell's tokens, so a generated view re-themes with the preset.
- Catalog version 1 is \`summary\` and \`checklist\`. \`stat\`, \`table\`, \`chart\`, \`steps\` and \`choice\` are drawn here but are a proposal for version 2: they need a schema with bounds and a record under \`docs/adr/\` before a model may emit them.
- The same renderer serves the transcript, the draft preview and a running app.`,
    `render(<A.UiSurface surface={{version:1,blocks:[
  {kind:"summary",title:"Resumen",text:"Tu mudanza tiene 8 tareas. Van 3 hechas y quedan 5 para las próximas dos semanas."},
  {kind:"stat",title:"Avance",stats:[{label:"Tareas hechas",value:"3 de 8",delta:"2 esta semana",trend:"up"},{label:"Días restantes",value:"12"},{label:"Presupuesto usado",value:"64 %",delta:"8 pts",trend:"down"}]},
  {kind:"checklist",title:"Semana 1",items:["Pedir cajas","Avisar al edificio","Contratar el camión"]},
  {kind:"chart",title:"Tareas por semana",data:[{label:"Semana 1",value:3},{label:"Semana 2",value:4},{label:"Semana 3",value:1}]},
]}} />);`,
  ],
  [
    "SummaryBlock", G, 130, true,
    `A title and a short paragraph of plain text. Pass \`title\` (up to 80 characters) and \`text\` (up to 480). Catalog version 1, kind \`summary\`.

- The first block of most surfaces: it says what the rest shows.
- Text is pre-wrapped and literal. No Markdown here; that is \`Response\`.`,
    `render(<A.SummaryBlock title="Resumen" text="Una lista de tareas para organizar la mudanza, agrupada por semana. Podrás marcar cada tarea cuando la termines." />);`,
  ],
  [
    "ChecklistBlock", G, 330, true,
    `A titled list of up to eight short items. Pass \`title\` and \`items\` (strings, up to 120 characters). Catalog version 1, kind \`checklist\`.

- Read-only in a chat and in a draft: each row shows an empty, hairline box, so it reads as a checklist that is not live yet.
- In a running app the host passes \`checked\` (booleans) and \`onToggle(index, next)\`, and the rows become real checkboxes. The model never sets that state; the app's own storage does.
- \`renderItem(text, index)\` replaces a row entirely.
- The Shell's ChecklistBlock takes no \`renderItem\`. It takes \`disabled\` while a toggle is saving: the boxes ignore input and keep focus (\`aria-disabled\`, not \`disabled\`).`,
    `function Demo(){ const [c,setC]=React.useState([true,false,false]);
  return <>
    <A.ChecklistBlock title="Semana 1 (vista previa)" items={["Pedir cajas","Avisar al edificio","Contratar el camión"]} />
    <A.ChecklistBlock title="Semana 1 (app en uso)" items={["Pedir cajas","Avisar al edificio","Contratar el camión"]} checked={c} onToggle={(i,v)=>setC(c.map((x,n)=>n===i?v:x))} />
  </>; }
render(<Demo />);`,
  ],
  [
    "StatBlock", G, 150, true,
    `Two to four headline numbers. Pass \`title\` and \`stats\` as \`{label, value, delta?, trend?}\` where \`trend\` is \`up\`, \`down\` or \`flat\`. Proposed for catalog version 2, kind \`stat\`.

- The name of each figure is in the system voice; the figure is \`text-figure\`, tight and tabular.
- \`value\` is a formatted string: the model writes "64 %", the block does no arithmetic.
- A delta shows an arrow and a spoken word as well as a tone, and \`up\` is not always good: choose the trend by what the number means.`,
    `render(<A.StatBlock title="Ventas de la semana" stats={[{label:"Pedidos",value:"1 284",delta:"12 %",trend:"up"},{label:"Ticket medio",value:"$ 38.400"},{label:"Devoluciones",value:"21",delta:"4",trend:"down"},{label:"Tiempo de entrega",value:"2,4 días",delta:"igual",trend:"flat"}]} />);`,
  ],
  [
    "TableBlock", G, 250, true,
    `A small read-only table. Pass \`title\`, \`columns\` (strings), \`rows\` (arrays of strings) and an optional \`caption\`. Proposed for catalog version 2, kind \`table\`.

- Column names in the system voice over one ink rule; rows under hairlines. No zebra, no cell borders.
- The first cell of each row is its header. Bound it at about 6 columns and 20 rows in the schema.
- Scrolls sideways inside its block on a phone; the page never does.`,
    `render(<A.TableBlock title="Inventario de bodega" caption="Leído de la fuente aprobada “Inventario”. 3 de 20 filas." columns={["Artículo","Cantidad","Ubicación"]} rows={[["Cajas grandes","12","Pasillo A"],["Cinta de embalar","4 rollos","Pasillo A"],["Plástico de burbujas","2 rollos","Pasillo C"]]} />);`,
  ],
  [
    "ChartBlock", G, 420, true,
    `One series of numbers as bars or a line. Pass \`title\`, \`kind\` (\`bar\` or \`line\`), \`data\` as \`{label, value}\` and an optional \`unit\`. Proposed for catalog version 2, kind \`chart\`.

- One series in \`chart-1\`, which is \`signal\`: data is one of the few places the hue belongs. Bars compare categories; a line shows change over ordered time.
- Every value is written next to its mark in mono, so the chart reads without colour and without hovering.
- \`chart-2\` is ink, for a second series beside the first. \`chart-3\` to \`chart-5\` exist for a host that draws more; label each mark directly.`,
    `render(<>
  <A.ChartBlock title="Pedidos por canal" data={[{label:"Tienda web",value:640},{label:"Marketplace",value:412},{label:"Teléfono",value:180},{label:"Local",value:52}]} />
  <A.ChartBlock title="Pedidos por día" kind="line" data={[{label:"Lun",value:120},{label:"Mar",value:180},{label:"Mié",value:160},{label:"Jue",value:240},{label:"Vie",value:310}]} />
</>);`,
  ],
  [
    "StepsBlock", G, 240, true,
    `An ordered plan with a state per step. Pass \`title\` and \`steps\` as \`{title, text?, status}\` with status \`done\`, \`current\` or \`todo\`. Proposed for catalog version 2, kind \`steps\`.

- For a plan the person will follow. What the agent itself is doing right now is \`ChainOfThought\`.
- Each state has its own icon shape and a spoken label, not only a colour.`,
    `render(<A.StepsBlock title="Plan de la mudanza" steps={[{title:"Reservar el camión",text:"Confirmado para el sábado 14.",status:"done"},{title:"Embalar la cocina",text:"Faltan las cajas grandes.",status:"current"},{title:"Cambiar la dirección en el banco",status:"todo"}]} />);`,
  ],
  [
    "ChoiceBlock", G, 330, true,
    `A question with two to five answers. Pass \`title\`, optional \`text\`, \`options\` as \`{id, label, description?}\`, \`multiple\`, and \`onSubmit(ids)\`; pass \`answered\` (ids) to lock it once sent. Proposed for catalog version 2, kind \`choice\`.

- The chosen option takes a \`signal\` edge on \`signal-soft\`: selection is what the hue is for.
- The only block that answers back, and it still runs nothing: the host turns the chosen ids into the next user message. The model cannot attach an action or a URL to an option.
- Once answered it locks and says so, so the transcript stays a faithful record.
- For a write that needs approval, use \`Confirmation\`.`,
    `function Demo(){ return <A.ChoiceBlock title="¿Cómo quieres agrupar las tareas?" text="Puedes cambiarlo después." answered={undefined} options={[{id:"week",label:"Por semana",description:"Tres grupos según la fecha."},{id:"room",label:"Por habitación",description:"Cocina, dormitorios y sala."},{id:"none",label:"Sin agrupar"}]} />; }
render(<Demo />);
setTimeout(function(){ var r=document.querySelector(".ag-radio"); if(r) r.click(); }, 60);`,
  ],

  /* ---------------- Shell ---------------- */
  [
    "ShellFrame", S, 560, false,
    `The Shell's layout: the rail on the paper and the content in one inset panel. Pass \`rail\` (a \`Rail\`), \`title\`, optional \`meta\` (badges) and \`actions\` (buttons) for the panel's bar, and the view as children.

- The panel is the only large surface on \`card\`, with \`radius-xl\` and a hairline. The rail has no edge of its own; the gap of paper around the panel separates them.
- The title is the name of the open chat or app, in \`text-title\` weight at a smaller size, never the product name.
- Children sit in a 46rem column. Put the \`Conversation\` first and the \`PromptInput\` last.
- At 720px and below the frame hides the rail behind a toggle in the bar labelled Navegación, and the panel takes the full width. The rail opens over the panel; Escape or a press outside closes it. Focus moves into the rail when it opens and back to the toggle when it closes. Pass \`railOpen\` and \`onRailOpenChange\`, and close it when the host navigates.`,
    `${chatDemo}
render(<div style={{width:"100%",height:520,margin:-20,minWidth:"calc(100% + 40px)"}}><A.ShellFrame rail={rail} title="Nuevo chat" actions={<A.Button variant="outline" size="sm">Compartir</A.Button>}>
  <div style={{flex:1,display:"grid",alignContent:"center"}}><A.ConversationEmptyState><A.Suggestions items={["Ayúdame a organizar mis ideas","Crea una app de lista para la mudanza"]} /></A.ConversationEmptyState></div>
  <A.PromptInput />
</A.ShellFrame></div>);`,
  ],
  [
    "AppCard", S, 250, true,
    `One App in a list. Pass \`name\`, optional \`description\`, \`visibility\` (\`private\`, \`shared\`, \`blueprint\`), \`sourced\`, \`updated\`, \`href\` and \`actions\`.

- The mark is the app's initial on \`secondary\`. Generated apps have no logo, and a letter is more honest than a stock icon.
- Visibility is always written out with an icon: Privada, Compartida, Blueprint.
- \`sourced\` marks an app with effective source requirements, possibly inherited: its own Data requirements, or ones it inherits through a Resource it reads or a Flow link (GLOSSARY, ADR 0017). Such an app cannot be shared, and the card says why before anyone tries.
- The name is the link. Keep \`actions\` to one or two icon buttons.
- The Shell's app list has one heading above it, the bar's \`h1\`, so the name is an \`h2\`. Every app the list shows belongs to the person, so each reads Privada today; \`sourced\` comes from the kernel's \`private\` flag, which is set when the app's effective requirements are not empty.`,
    `render(<>
  <A.AppCard name="Lista para la mudanza" description="8 tareas, 3 hechas" updated="Actualizada hoy" href="#" actions={<A.Button variant="ghost" size="icon" aria-label="Compartir"><A.Icon name="share-2" /></A.Button>} />
  <A.AppCard name="Inventario de bodega" visibility="private" sourced updated="Hace 3 días" href="#" />
  <A.AppCard name="Seguimiento de pedidos" visibility="blueprint" description="Instalada desde un Blueprint de ana@empresa.com" href="#" />
</>);`,
  ],
  [
    "Rail", S, 470, false,
    `The Shell's left rail: workspace, Nuevo chat, chats and apps. Pass \`workspace\`, \`chats\` and \`apps\` as \`{id, title, href?}\`, the \`current\` id, \`onNew\`, \`onSelect(item, kind)\`, an optional \`shortcut\` and \`footer\`. The Shell also passes \`logo\` (the preset's), \`workspacePicker\` (a ghost \`Select\` for a person in more than one workspace), \`appsHref\` (the Apps heading links to the app list), \`appsCurrent\` (the app list is on screen, so the heading is current) and \`onCreateApp\`.

- It sits directly on the paper (\`sidebar\` is \`background\`), 14.5rem wide, with no border. Use it inside \`ShellFrame\`.
- Section names are in the system voice. Rows are plain text with no icons; the current one is \`sidebar-accent\`, semibold, and carries \`aria-current\`.
- Nuevo chat is an outline button, not the primary one: the primary action of the screen is in the panel.
- Empty lists say so in a sentence ("Aún no tienes chats."), never a blank space. Leave a list \`undefined\` until it loads, so a list that failed to load does not claim to be empty.
- \`onSelect\` takes only a plain click; a click with a modifier keeps the browser's new tab or window.
- Show \`shortcut\` only for a shortcut that works.`,
    `${chatDemo}
render(rail);`,
  ],
  [
    "TurnBadge", S, 72, false,
    `The state of a Turn, in the Shell's words. Pass \`state\`: \`streaming\`, \`cancelled\`, \`failed\`, \`interrupted\` or \`completed\`.

- En curso, Detenida, Error, Interrumpida, Completada. \`Message\` shows it for every state but \`completed\`.
- A dot and the word; the dot pulses while the turn streams.
- These are the kernel's turn states, not the AI SDK's \`status\`; map from the stored turn.`,
    `render(<>{["streaming","cancelled","failed","interrupted","completed"].map(s => <A.TurnBadge key={s} state={s} />)}</>);`,
  ],
  [
    "ThemeSettings", S, 310, true,
    `The body of Configuración: choose a Theme preset and light, dark or system mode. Pass \`presets\` as \`{id, name, swatches}\`, the current \`preset\` and \`mode\`, and \`onChange({preset, mode})\`.

- Each preset is a small card with a strip of its own colours (\`background\`, \`secondary\`, \`primary\`, \`signal\`), so a person recognises it before choosing. The chosen one takes an ink edge.
- Mode is a segmented control.
- The choice applies at once and is kept in the browser. There is no save button.`,
    `function Demo(){ const [v,setV]=React.useState({preset:"ag-os",mode:"system"});
  return <A.ThemeSettings {...v} onChange={setV} presets={[{id:"ag-os",name:"ag-os",swatches:["#f3f3f0","#e9e9e4","#151513","#2548e8"]},{id:"andes",name:"Andes",swatches:["#f6f4ef","#dcefe9","#1f2a27","#0f6b5f"]}]} />; }
render(<Demo />);`,
  ],

  /* ---------------- Page ---------------- */
  [
    "ChatWorkspace", "Pages", 900, false,
    `The whole Shell with a chat in progress: \`ShellFrame\`, \`Rail\`, a \`Conversation\` rendered from AI SDK messages, the agent's trace, a generated \`UiSurface\`, a pending \`Confirmation\` and the \`PromptInput\`.

- Read it for proportion: how little \`signal\` there is, where the one shadow falls, and how the reading size of a message differs from the interface around it.
- It is a composition of the components above with no styles of its own. Build a new screen the same way.`,
    `${chatDemo}
const msgs = [
  {id:"1",role:"user",parts:[{type:"text",text:"Crea una app de lista para la mudanza"}]},
  {id:"2",role:"assistant",parts:[
    {type:"reasoning",text:"Agrupé las tareas por semana."},
    {type:"tool-readSource",toolCallId:"t0",state:"output-available",input:{source:"inventario"},output:"20 filas"},
    {type:"text",text:"Preparé un borrador con **8 tareas** agrupadas por semana. Revisa la lista antes de crear la app."},
    {type:"tool-displayUi",toolCallId:"t1",state:"output-available",output:{version:1,blocks:[
      {kind:"stat",title:"Avance",stats:[{label:"Tareas hechas",value:"3 de 8"},{label:"Días restantes",value:"12"},{label:"Presupuesto usado",value:"64 %"}]},
      {kind:"checklist",title:"Semana 1",items:["Pedir cajas","Avisar al edificio","Contratar el camión"]}]}},
  ]},
];
render(<div style={{margin:-20,minWidth:"calc(100% + 40px)",minHeight:900,display:"grid"}}><A.ShellFrame rail={rail} title="Lista para la mudanza" meta={<><A.Badge icon="lock">Privada</A.Badge><A.Badge tone="signal">Borrador</A.Badge></>} actions={<A.Button variant="outline" size="sm">Compartir</A.Button>}>
  <div style={{display:"grid",gap:"var(--space-6)"}}>
    {msgs.map(m => <A.Message key={m.id} from={m.role}><A.MessageParts message={m} /></A.Message>)}
    <A.Confirmation title="Crear la app “Lista para la mudanza”" description="App privada en tu workspace. No se hará nada hasta que respondas." />
  </div>
  <div style={{marginTop:"auto"}}><A.PromptInput tools={<A.Button variant="outline" size="sm">Fuentes (2)</A.Button>} notice="Enter para enviar" /></div>
</A.ShellFrame></div>);`,
    { page: true, width: 1200 },
  ],
];
