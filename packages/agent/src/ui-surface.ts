import { z } from "zod";

const title = z.string().trim().min(1).max(80);

export const uiSurfaceSchema = z.strictObject({
  version: z.literal(1),
  blocks: z
    .array(
      z.discriminatedUnion("kind", [
        z.strictObject({ kind: z.literal("summary"), title, text: z.string().trim().min(1).max(480) }),
        z.strictObject({
          kind: z.literal("checklist"),
          title,
          items: z.array(z.string().trim().min(1).max(120)).min(1).max(8),
        }),
      ]),
    )
    .min(1)
    .max(4),
});

export type UiSurfaceV1 = z.infer<typeof uiSurfaceSchema>;
