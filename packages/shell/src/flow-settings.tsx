import { useState } from "react";
import {
  commitName,
  constantField,
  constantInput,
  delayDraft,
  delayField,
  nameField,
  nameInput,
  switchWatch,
  watchListField,
} from "./flow-editing.ts";
import {
  ancestors,
  type Canvas,
  type ConstantType,
  comparisons,
  connect,
  constantTypes,
  discardDrafts,
  disconnect,
  draftOf,
  type FieldDraft,
  type FlowApp,
  type FlowArgument,
  type FlowNode,
  type FlowReference,
  idProblem,
  invalidDrafts,
  isTriggerKind,
  type Json,
  kinds,
  MAX_DELAY,
  MIN_DELAY,
  removeNode,
  replaceNode,
  setDraft,
  setTrigger,
  shiftDrafts,
  successors,
  triggerKinds,
} from "./flow-model.ts";
import { Alert, Button, Dialog, Field, Icon, Input, Select } from "./ui";

const OTHER_METHOD = "\u0000otro";

/** Changes a node, and with `drafts` the drafts of its fields, in one canvas change. */
type Edit = (node: FlowNode, drafts?: (canvas: Canvas) => Canvas) => void;
type ConstantText = { type: ConstantType; text: string };

/** A node's settings, in a sheet over the canvas. */
export function NodePanel({
  canvas,
  node,
  apps,
  error,
  onChange,
  onRenamed,
  onRemoved,
  onClose,
}: {
  canvas: Canvas;
  node: FlowNode;
  apps: FlowApp[];
  error: string | undefined;
  onChange: (next: Canvas, touched?: string) => void;
  onRenamed: (id: string) => void;
  onRemoved: () => void;
  onClose: (focus?: string) => void;
}) {
  const [name, setName] = useState(node.id);
  const [linkTo, setLinkTo] = useState<string>();
  const [linkError, setLinkError] = useState<string>();
  const shownName = nameField(canvas, node.id, name);
  const problem = draftOf(canvas, node.id, "name") && idProblem(canvas.spec, node.id, shownName);
  const update: Edit = (next, drafts = (same) => same) => onChange(drafts(replaceNode(canvas, next)), node.id);
  const readable = [...ancestors(canvas.spec, node.id)];
  const next = successors(canvas.spec, node.id);
  const candidates = canvas.spec.nodes.filter(
    (item) => item.id !== node.id && !next.includes(item.id) && !isTriggerKind(item.kind),
  );

  // An invalid name stays a draft on the step, so closing the sheet never drops it.
  const rename = () => {
    const named = commitName(canvas, node.id, shownName);
    if (named.canvas === canvas) return named.id;
    onChange(named.canvas, node.id);
    if (named.id !== node.id) onRenamed(named.id);
    return named.id;
  };
  const close = () => onClose(rename());

  return (
    <Dialog
      open
      onOpenChange={close}
      title={kinds[node.kind].label}
      description={isTriggerKind(node.kind) ? "El disparador inicia cada ejecución." : undefined}
      className="flow-sheet"
      footer={
        <>
          {isTriggerKind(node.kind) ? null : (
            <Button
              variant="destructive"
              onClick={() => {
                const parent = canvas.spec.edges.find((edge) => edge.to === node.id)?.from;
                onChange(removeNode(canvas, node.id));
                onRemoved();
                onClose(parent);
              }}
            >
              Eliminar paso
            </Button>
          )}
          <Button onClick={close}>Listo</Button>
        </>
      }
    >
      <div className="flow-form">
        {error ? <Alert tone="destructive">{error}</Alert> : null}
        <Field label="Nombre del paso" hint="Otros pasos lo usan para leer su salida." error={problem}>
          <Input
            value={shownName}
            onChange={(event) => {
              setName(event.target.value);
              onChange(nameInput(canvas, node.id, event.target.value), node.id);
            }}
            onBlur={rename}
            onKeyDown={(event) => {
              if (event.key === "Enter") rename();
            }}
          />
        </Field>
        <NodeFields node={node} apps={apps} canvas={canvas} readable={readable} onChange={update} />
        {invalidDrafts(canvas).has(node.id) ? (
          <Alert
            tone="warning"
            action={
              <Button size="sm" variant="outline" onClick={() => onChange(discardDrafts(canvas, node.id))}>
                Descartar
              </Button>
            }
          >
            Un valor no es válido. El flujo guarda el último valor válido cuando lo corriges, o puedes descartar lo que
            escribiste.
          </Alert>
        ) : null}
        <fieldset className="flow-group">
          <legend className="ag-label">Pasos siguientes</legend>
          {next.length ? (
            <ul className="flow-links">
              {next.map((target) => (
                <li key={target}>
                  <span>
                    <Icon name="arrow-down" size={14} /> {target}
                  </span>
                  <Button variant="ghost" size="sm" onClick={() => onChange(disconnect(canvas, node.id, target))}>
                    Quitar
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="ag-hint">Ningún paso sigue a este.</p>
          )}
          {candidates.length ? (
            <div className="flow-inline">
              <Select
                aria-label="Paso que sigue"
                placeholder="Elige un paso…"
                value={linkTo}
                options={candidates.map((item) => ({
                  value: item.id,
                  label: `${item.id} · ${kinds[item.kind].label}`,
                }))}
                onValueChange={(value) => {
                  setLinkTo(value);
                  setLinkError(undefined);
                }}
              />
              <Button
                variant="outline"
                disabled={!linkTo}
                onClick={() => {
                  if (!linkTo) return;
                  const joined = connect(canvas, node.id, linkTo);
                  if (typeof joined === "string") setLinkError(joined);
                  else {
                    onChange(joined);
                    setLinkTo(undefined);
                  }
                }}
              >
                Conectar
              </Button>
            </div>
          ) : null}
          {linkError ? (
            <p className="ag-error" role="alert">
              <Icon name="circle-alert" size={14} />
              {linkError}
            </p>
          ) : null}
        </fieldset>
      </div>
    </Dialog>
  );
}

function NodeFields({
  node,
  apps,
  canvas,
  readable,
  onChange,
}: {
  node: FlowNode;
  apps: FlowApp[];
  canvas: Canvas;
  readable: string[];
  onChange: Edit;
}) {
  const triggerSelect = (
    <Field label="Tipo de disparador">
      <Select
        value={node.kind}
        options={triggerKinds.map((kind) => ({ value: kind, label: kinds[kind].label }))}
        onValueChange={(kind) => {
          const swapped = setTrigger(canvas, kind as (typeof triggerKinds)[number]).spec.nodes.find(
            (item) => item.id === node.id,
          );
          if (swapped) onChange(swapped);
        }}
      />
    </Field>
  );
  switch (node.kind) {
    case "trigger.manual":
      return (
        <>
          {triggerSelect}
          <p className="ag-hint">Ejecutas el flujo con el botón Ejecutar.</p>
        </>
      );
    case "trigger.schedule":
      return (
        <>
          {triggerSelect}
          <Field label="Horario (cron)" hint="Cinco campos en UTC: minuto, hora, día, mes y día de la semana.">
            <Input
              value={node.cron}
              className="flow-mono"
              spellCheck={false}
              autoComplete="off"
              translate="no"
              onChange={(event) => onChange({ ...node, cron: event.target.value })}
            />
          </Field>
        </>
      );
    case "trigger.change": {
      const { watch } = node;
      // Keyed by the kind it watches, so a switch does not leave the other kind's text in a reused input.
      const listField = watchListField(watch);
      const list = (value: string) =>
        value
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean);
      return (
        <>
          {triggerSelect}
          <Field label="Qué cambio lo inicia">
            <Select
              value={watch.kind}
              options={[
                { value: "kv", label: "Claves de un recurso kv" },
                { value: "sqlite", label: "Tablas de una app" },
              ]}
              onValueChange={(kind) => onChange(switchWatch(node, kind, apps))}
            />
          </Field>
          {watch.kind === "kv" ? (
            <>
              <Field label="Id del recurso kv">
                <Input
                  value={watch.resourceId}
                  className="flow-mono"
                  spellCheck={false}
                  autoComplete="off"
                  translate="no"
                  onChange={(event) =>
                    onChange({ ...node, watch: { ...watch, resourceId: event.target.value.trim() } })
                  }
                />
              </Field>
              <Field label={listField.label} hint="Separadas por comas.">
                <Input
                  key={listField.key}
                  defaultValue={listField.text}
                  onChange={(event) => onChange({ ...node, watch: { ...watch, keys: list(event.target.value) } })}
                />
              </Field>
            </>
          ) : (
            <>
              <AppPicker
                apps={apps}
                value={watch.appId}
                onChange={(appId) => onChange({ ...node, watch: { ...watch, appId } })}
              />
              <Field label={listField.label} hint="Separadas por comas.">
                <Input
                  key={listField.key}
                  defaultValue={listField.text}
                  onChange={(event) => onChange({ ...node, watch: { ...watch, tables: list(event.target.value) } })}
                />
              </Field>
            </>
          )}
        </>
      );
    }
    case "app.invoke":
      return <InvokeFields node={node} apps={apps} canvas={canvas} readable={readable} onChange={onChange} />;
    case "branch":
      return <BranchFields node={node} canvas={canvas} readable={readable} onChange={onChange} />;
    case "delay":
      return <DelayField node={node} draft={draftOf(canvas, node.id, "minutes")} onChange={onChange} />;
    case "approval":
      return (
        <p className="ag-hint">
          El flujo se detiene aquí hasta que apruebes o rechaces el paso en Ejecuciones. Si lo rechazas, la ejecución
          falla.
        </p>
      );
  }
}

function DelayField({
  node,
  draft,
  onChange,
}: {
  node: Extract<FlowNode, { kind: "delay" }>;
  draft: FieldDraft | undefined;
  onChange: Edit;
}) {
  const [typed, setTyped] = useState<string>();
  return (
    <Field label="Minutos de espera" hint="De 1 minuto a 30 días (43 200 minutos)." error={draft?.error}>
      <Input
        type="number"
        inputMode="numeric"
        min={MIN_DELAY}
        max={MAX_DELAY}
        value={delayField(draft, typed, node.minutes)}
        onChange={(event) => {
          const text = event.target.value;
          setTyped(text);
          const result = delayDraft(text);
          onChange("minutes" in result ? { ...node, minutes: result.minutes } : node, (canvas) =>
            setDraft(canvas, node.id, "minutes", "error" in result ? { text, error: result.error } : undefined),
          );
        }}
      />
    </Field>
  );
}

function AppPicker({ apps, value, onChange }: { apps: FlowApp[]; value: string; onChange: (appId: string) => void }) {
  if (!apps.length) {
    return (
      <Field label="Id de la app" hint="Este workspace no tiene apps que puedas elegir de una lista.">
        <Input
          value={value}
          className="flow-mono"
          spellCheck={false}
          autoComplete="off"
          translate="no"
          onChange={(event) => onChange(event.target.value.trim())}
        />
      </Field>
    );
  }
  return (
    <Field label="App">
      <Select
        value={value || undefined}
        placeholder="Elige una app…"
        options={apps.map((app) => ({ value: app.id, label: app.name }))}
        onValueChange={onChange}
      />
    </Field>
  );
}

function InvokeFields({
  node,
  apps,
  canvas,
  readable,
  onChange,
}: {
  node: Extract<FlowNode, { kind: "app.invoke" }>;
  apps: FlowApp[];
  canvas: Canvas;
  readable: string[];
  onChange: Edit;
}) {
  const methods = apps.find((app) => app.id === node.appId)?.methods;
  const known = methods?.find((method) => method.name === node.method);
  const [typing, setTyping] = useState(Boolean(node.method) && !known);
  const params = known?.params ?? [];
  const setArgument = (index: number, value: FlowArgument, draft?: FieldDraft) =>
    onChange({ ...node, arguments: node.arguments.map((item, at) => (at === index ? value : item)) }, (next) =>
      setDraft(next, node.id, `arguments.${index}`, draft),
    );

  return (
    <>
      <AppPicker apps={apps} value={node.appId} onChange={(appId) => onChange({ ...node, appId })} />
      {methods && !typing ? (
        <Field label="Método" hint="Los métodos que conoce la plantilla de esta app.">
          <Select
            value={node.method || undefined}
            placeholder="Elige un método…"
            options={[
              ...methods.map((method) => ({
                value: method.name,
                label: method.name,
                ...(method.params.length ? { description: `Recibe ${method.params.join(" y ")}` } : {}),
              })),
              { value: OTHER_METHOD, label: "Otro método…" },
            ]}
            onValueChange={(value) => {
              if (value === OTHER_METHOD) {
                setTyping(true);
                onChange({ ...node, method: "" });
              } else onChange({ ...node, method: value });
            }}
          />
        </Field>
      ) : (
        <Field
          label="Método"
          hint={methods ? "Escribe el nombre exacto del método." : "Escribe el nombre del método que la app expone."}
        >
          <Input
            value={node.method}
            className="flow-mono"
            spellCheck={false}
            autoComplete="off"
            translate="no"
            onChange={(event) => onChange({ ...node, method: event.target.value.trim() })}
          />
        </Field>
      )}
      {methods && typing ? (
        <Button variant="link" size="sm" onClick={() => setTyping(false)}>
          Elegir de la lista
        </Button>
      ) : null}
      <fieldset className="flow-group">
        <legend className="ag-label">Argumentos</legend>
        {node.arguments.length === 0 ? <p className="ag-hint">Este paso no envía argumentos.</p> : null}
        {node.arguments.map((item, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: arguments are positional, so the position is the identity.
          <div className="flow-argument" key={`${node.id}-${index}`}>
            <div className="flow-argument-head">
              <span className="flow-argument-name">
                {params[index] ? `${index + 1}. ${params[index]}` : `${index + 1}.`}
              </span>
              <Button
                variant="ghost"
                size="sm"
                onClick={() =>
                  onChange({ ...node, arguments: node.arguments.filter((_, at) => at !== index) }, (next) =>
                    shiftDrafts(next, node.id, "arguments", index),
                  )
                }
              >
                Quitar
              </Button>
            </div>
            <ArgumentEditor
              value={item}
              draft={draftOf(canvas, node.id, `arguments.${index}`)}
              readable={readable}
              onChange={(value, draft) => setArgument(index, value, draft)}
            />
          </div>
        ))}
        <Button
          variant="outline"
          size="sm"
          icon="plus"
          onClick={() => onChange({ ...node, arguments: [...node.arguments, { constant: "" }] })}
        >
          Añadir argumento
        </Button>
      </fieldset>
    </>
  );
}

const sourceOptions = (readable: string[]) => [
  { value: "\u0000input", label: "Entrada del flujo" },
  ...readable.map((id) => ({ value: id, label: `Salida de ${id}` })),
];

function ReferenceEditor({
  value,
  readable,
  onChange,
}: {
  value: FlowReference;
  readable: string[];
  onChange: (value: FlowReference) => void;
}) {
  return (
    <>
      <Field label="De dónde lee">
        <Select
          value={value.source === "input" ? "\u0000input" : value.node}
          options={sourceOptions(readable)}
          onValueChange={(source) =>
            onChange(
              source === "\u0000input"
                ? { source: "input", pointer: value.pointer }
                : { source: "node", node: source, pointer: value.pointer },
            )
          }
        />
      </Field>
      <Field label="Puntero JSON" hint="Vacío para todo el valor; /items/2 para el tercer elemento.">
        <Input
          value={value.pointer}
          className="flow-mono"
          spellCheck={false}
          autoComplete="off"
          translate="no"
          placeholder="/items/0"
          onChange={(event) => onChange({ ...value, pointer: event.target.value })}
        />
      </Field>
    </>
  );
}

function ConstantEditor({
  value,
  draft,
  onInput,
}: {
  value: unknown;
  draft: FieldDraft | undefined;
  onInput: (input: { value: Json } | { draft: FieldDraft }) => void;
}) {
  const [typed, setTyped] = useState<ConstantText>();
  const shown = constantField(draft, typed, value);
  const set = (next: ConstantText) => {
    setTyped(next);
    onInput(constantInput(next));
  };
  return (
    <div className="flow-constant">
      <Field label="Tipo">
        <Select
          value={shown.type}
          options={constantTypes}
          onValueChange={(type) =>
            set({ type: type as ConstantType, text: type === "boolean" ? "true" : type === "number" ? "0" : "" })
          }
        />
      </Field>
      {shown.type === "boolean" ? (
        <Field label="Valor">
          <Select
            value={shown.text}
            options={[
              { value: "true", label: "Sí" },
              { value: "false", label: "No" },
            ]}
            onValueChange={(text) => set({ ...shown, text })}
          />
        </Field>
      ) : (
        <Field label="Valor" error={draft?.error}>
          <Input
            value={shown.text}
            className={shown.type === "json" ? "flow-mono" : undefined}
            inputMode={shown.type === "number" ? "decimal" : undefined}
            onChange={(event) => set({ type: shown.type, text: event.target.value })}
          />
        </Field>
      )}
    </div>
  );
}

function ArgumentEditor({
  value,
  draft,
  readable,
  onChange,
}: {
  value: FlowArgument;
  draft: FieldDraft | undefined;
  readable: string[];
  onChange: (value: FlowArgument, draft?: FieldDraft) => void;
}) {
  const constant = "constant" in value;
  return (
    <>
      <Field label="Origen">
        <Select
          value={constant ? "constant" : "reference"}
          options={[
            { value: "constant", label: "Un valor fijo" },
            { value: "reference", label: "Un valor leído" },
          ]}
          onValueChange={(kind) => onChange(kind === "constant" ? { constant: "" } : { source: "input", pointer: "" })}
        />
      </Field>
      {constant ? (
        <ConstantEditor
          value={value.constant}
          draft={draft}
          onInput={(input) =>
            onChange("value" in input ? { constant: input.value } : value, "draft" in input ? input.draft : undefined)
          }
        />
      ) : (
        <ReferenceEditor value={value} readable={readable} onChange={onChange} />
      )}
    </>
  );
}

function BranchFields({
  node,
  canvas,
  readable,
  onChange,
}: {
  node: Extract<FlowNode, { kind: "branch" }>;
  canvas: Canvas;
  readable: string[];
  onChange: Edit;
}) {
  const targets = successors(canvas.spec, node.id);
  const targetOptions = targets.map((id) => ({ value: id, label: id }));
  /** `draft` sets the draft of the case's value, `null` clears it, and `undefined` leaves it as it is. */
  const setCase = (index: number, item: (typeof node.cases)[number], draft?: FieldDraft | null) =>
    onChange({ ...node, cases: node.cases.map((current, at) => (at === index ? item : current)) }, (next) =>
      draft === undefined ? next : setDraft(next, node.id, `cases.${index}.value`, draft ?? undefined),
    );
  const { default: fallback, ...rest } = node;
  return (
    <>
      <p className="ag-hint">
        La bifurcación sigue el primer caso que se cumple. Los pasos de los otros caminos quedan omitidos.
      </p>
      {node.cases.map((item, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the kernel takes the first case that holds, so order is identity.
        <fieldset className="flow-group" key={`${node.id}-case-${index}`}>
          <legend className="ag-label">Caso {index + 1}</legend>
          <ReferenceEditor
            value={item.read}
            readable={readable}
            onChange={(read) => setCase(index, { ...item, read })}
          />
          <Field label="Comparación">
            <Select
              value={item.compare}
              options={comparisons}
              onValueChange={(compare) => {
                const { value: _, ...base } = item;
                const typed = compare as (typeof comparisons)[number]["value"];
                setCase(
                  index,
                  typed === "exists"
                    ? { ...base, compare: typed }
                    : {
                        ...base,
                        compare: typed,
                        value:
                          typed === "less_than" || typed === "greater_than"
                            ? typeof item.value === "number"
                              ? item.value
                              : 0
                            : (item.value ?? ""),
                      },
                  // "existe" has no value, so the value's draft goes with the field.
                  typed === "exists" ? null : undefined,
                );
              }}
            />
          </Field>
          {item.compare === "exists" ? null : (
            <ConstantEditor
              key={item.compare}
              value={item.value}
              draft={draftOf(canvas, node.id, `cases.${index}.value`)}
              onInput={(input) =>
                "value" in input
                  ? setCase(index, { ...item, value: input.value }, null)
                  : setCase(index, item, input.draft)
              }
            />
          )}
          <Field label="Ir a">
            <Select
              value={item.to || undefined}
              placeholder="Elige un paso siguiente…"
              options={targetOptions}
              onValueChange={(to) => setCase(index, { ...item, to })}
            />
          </Field>
          <Button
            variant="ghost"
            size="sm"
            onClick={() =>
              onChange({ ...node, cases: node.cases.filter((_, at) => at !== index) }, (next) =>
                shiftDrafts(next, node.id, "cases", index),
              )
            }
          >
            Quitar el caso {index + 1}
          </Button>
        </fieldset>
      ))}
      {targets.length ? (
        <Button
          variant="outline"
          size="sm"
          icon="plus"
          onClick={() =>
            onChange({
              ...node,
              cases: [
                ...node.cases,
                { read: { source: "input", pointer: "" }, compare: "exists", to: targets[0] as string },
              ],
            })
          }
        >
          Añadir caso
        </Button>
      ) : (
        <p className="ag-hint">Conecta primero los pasos que siguen a la bifurcación.</p>
      )}
      <Field label="Si ningún caso se cumple">
        <Select
          value={fallback ?? "\u0000none"}
          options={[{ value: "\u0000none", label: "No seguir" }, ...targetOptions]}
          onValueChange={(value) => onChange(value === "\u0000none" ? rest : { ...rest, default: value })}
        />
      </Field>
    </>
  );
}
