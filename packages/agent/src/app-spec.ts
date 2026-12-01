import { z } from "zod";

export const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((value) => value.isWellFormed() && !value.includes("\0"));

export const checklistSpecSchema = z.strictObject({
  version: z.literal(1),
  kind: z.literal("checklist"),
  title: text(80),
  items: z.array(text(120)).min(1).max(20),
});

const collection = z.string().regex(/^[a-z][a-z0-9-]{0,23}$/);
const sales = z.literal("sales");
const state = z.literal("state");
const formFields = z
  .array(
    z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("text"), label: text(60) }),
      z.strictObject({
        kind: z.literal("select"),
        label: text(60),
        options: z
          .array(text(60))
          .min(1)
          .max(12)
          .refine((options) => new Set(options).size === options.length),
      }),
    ]),
  )
  .min(1)
  .max(6)
  .refine((fields) => new Set(fields.map((field) => field.label)).size === fields.length);

const form = z.strictObject({
  kind: z.literal("form"),
  title: text(80),
  binding: state,
  collection,
  action: text(32).optional(),
});

const localBlocks = [
  z.strictObject({ kind: z.literal("text"), title: text(80), text: text(480) }),
  z.strictObject({ kind: z.literal("badge"), text: text(48) }),
  z.strictObject({ kind: z.literal("table"), title: text(80), binding: state, collection }),
  z.strictObject({
    kind: z.literal("checklist"),
    title: text(80),
    binding: state,
    collection,
    items: z.array(text(120)).max(20),
  }),
  z.union([form.extend({ label: text(60) }), form.extend({ fields: formFields })]),
  z.strictObject({ kind: z.literal("list"), title: text(80), binding: state, collection }),
  z.strictObject({ kind: z.literal("detail"), title: text(80), binding: state, collection }),
  z.strictObject({ kind: z.literal("board"), title: text(80), binding: state, collection, statusField: text(60) }),
] as const;

const appBlockSchema = z.union([
  ...localBlocks,
  z.strictObject({
    kind: z.literal("filters"),
    title: text(80),
    binding: sales,
    fields: z
      .array(z.enum(["region", "month"]))
      .min(1)
      .max(2)
      .refine((fields) => new Set(fields).size === fields.length),
  }),
  z.strictObject({
    kind: z.literal("stat"),
    title: text(80),
    binding: sales,
    metric: z.enum(["revenue", "orders", "attainment"]),
  }),
  z.strictObject({
    kind: z.literal("chart"),
    title: text(80),
    binding: sales,
    metric: z.enum(["revenue", "orders"]),
    style: z.enum(["bar", "line"]),
  }),
  z.strictObject({
    kind: z.literal("table"),
    title: text(80),
    binding: sales,
    columns: z
      .array(z.enum(["month", "region", "revenue", "target", "orders"]))
      .min(1)
      .max(5)
      .refine((columns) => new Set(columns).size === columns.length),
  }),
]);

const compositionSchema = <Block extends z.ZodType<z.infer<typeof appBlockSchema>>>(block: Block) =>
  z
    .strictObject({
      version: z.literal(2),
      title: text(80),
      sections: z
        .array(
          z.strictObject({
            title: text(80).optional(),
            columns: z
              .array(z.strictObject({ blocks: z.array(block).min(1).max(5) }))
              .min(1)
              .max(3),
          }),
        )
        .min(1)
        .max(8),
    })
    .refine((spec) => {
      const blocks = compositionBlocks(spec);
      const lists = blocks.flatMap((block) => (block.kind === "checklist" ? [block.collection] : []));
      const forms = blocks.filter((block) => block.kind === "form");
      return (
        blocks.length <= 24 &&
        new Set(lists).size === lists.length &&
        forms.every(
          (form) =>
            !("fields" in form) ||
            (!lists.includes(form.collection) &&
              forms.filter((other) => other.collection === form.collection).length === 1),
        )
      );
    })
    .refine(
      (spec) => {
        const blocks = compositionBlocks(spec);
        const boards = blocks.filter((block) => block.kind === "board");
        const tables = new Set(
          blocks.flatMap((block) => (block.kind === "table" && block.binding === "state" ? [block.collection] : [])),
        );
        return (
          new Set(boards.map((board) => board.collection)).size === boards.length &&
          blocks.every((block) => {
            if (block.kind !== "detail" && block.kind !== "board") return true;
            const form = blocks.find((form) => form.kind === "form" && form.collection === block.collection);
            if (form?.kind !== "form" || !("fields" in form)) return false;
            if (block.kind === "detail") return tables.has(block.collection);
            return (boardStatusField(form.fields, block.statusField)?.options.length ?? 0) >= 2;
          })
        );
      },
      {
        message:
          "Vincula detail con una tabla y un formulario con fields; vincula un solo board por colección con un campo select de al menos dos opciones.",
      },
    );

export const compositionSpecSchema = compositionSchema(appBlockSchema);
export const localCompositionSpecSchema = compositionSchema(z.union(localBlocks));

export const salesSnapshotSchema = z.strictObject({
  rows: z
    .array(
      z.strictObject({
        month: z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/),
        region: text(40).refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value)),
        revenue: z.int().min(0).max(100_000_000),
        target: z.int().min(0).max(100_000_000),
        orders: z.int().min(0).max(10_000_000),
      }),
    )
    .min(1)
    .max(36)
    .refine((rows) => new Set(rows.map(({ month, region }) => month + region)).size === rows.length),
});

export const appSpecSchema = z.discriminatedUnion("version", [checklistSpecSchema, compositionSpecSchema]);
export type AppSpec = z.infer<typeof appSpecSchema>;
export type ChecklistSpec = z.infer<typeof checklistSpecSchema>;
export type CompositionSpec = z.infer<typeof compositionSpecSchema>;
export type AppBlock = z.infer<typeof appBlockSchema>;
export type SalesSnapshot = z.infer<typeof salesSnapshotSchema>;
export type AppState = Record<string, ({ text: string; done: boolean } | { id?: string; values: string[] })[]>;

export function boardStatusField(fields: z.infer<typeof formFields>, label: string) {
  const index = fields.findIndex((field) => field.label === label);
  const field = fields[index];
  if (field?.kind === "select") return { index, options: field.options };
}

export function parseFormValues(fields: z.infer<typeof formFields>, input: unknown) {
  const result = z.array(text(120)).length(fields.length).safeParse(input);
  if (
    !result.success ||
    fields.some(
      (field, index) => field.kind === "select" && !field.options.some((option) => option === result.data[index]),
    )
  )
    return;
  return result.data;
}

export function compositionBlocks(spec: { sections: { columns: { blocks: AppBlock[] }[] }[] }): AppBlock[] {
  return spec.sections.flatMap((section) => section.columns.flatMap((column) => column.blocks));
}

export function usesSales(spec: CompositionSpec) {
  return compositionBlocks(spec).some((block) => "binding" in block && block.binding === "sales");
}

export function composeChecklist(title: string, items: string[] = []): CompositionSpec {
  return {
    version: 2,
    title,
    sections: [
      {
        columns: [
          {
            blocks: [
              { kind: "checklist", title: "Tareas", binding: "state", collection: "items", items },
              { kind: "form", title: "Nueva tarea", binding: "state", collection: "items", label: "Nueva tarea" },
            ],
          },
        ],
      },
    ],
  };
}
