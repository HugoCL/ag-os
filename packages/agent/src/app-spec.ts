import { z } from "zod";

export const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((value) => value.isWellFormed() && !value.includes("\0"));

export const appSpecSchema = z.strictObject({
  version: z.literal(1),
  kind: z.literal("checklist"),
  title: text(80),
  items: z.array(text(120)).min(1).max(20),
});

export type AppSpec = z.infer<typeof appSpecSchema>;
