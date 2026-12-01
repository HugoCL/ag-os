import { z } from "zod";

/** The serialized size of one proposed FlowSpec. The kernel refuses a larger proposal with the same bound. */
export const MAX_PROPOSED_FLOW_BYTES = 32_768;

const name = z
  .string()
  .min(1)
  .max(64)
  .refine((value) => value.isWellFormed() && !/\p{Cc}/u.test(value));
const pointer = z.string().max(64);
const reference = z.union([
  z.strictObject({ source: z.literal("input"), pointer }),
  z.strictObject({ source: z.literal("node"), node: name, pointer }),
]);
const constant = z.union([z.string().max(500), z.number(), z.boolean(), z.null()]);

/**
 * The FlowSpec that `proposeFlow` takes: version 1 with its manual and scheduled triggers, App calls, branches, delays,
 * and approvals, at most 50 nodes and 32 KiB. A constant is a scalar. The kernel parses it again against the chat's
 * workspace, so this schema only bounds what the model can send.
 */
export const proposedFlowSchema = z
  .strictObject({
    version: z.literal(1),
    nodes: z
      .array(
        z.discriminatedUnion("kind", [
          z.strictObject({ id: name, kind: z.literal("trigger.manual") }),
          z.strictObject({ id: name, kind: z.literal("trigger.schedule"), cron: z.string().max(64) }),
          z.strictObject({
            id: name,
            kind: z.literal("app.invoke"),
            appId: name,
            method: name,
            arguments: z.array(z.union([z.strictObject({ constant }), reference])).max(8),
          }),
          z.strictObject({
            id: name,
            kind: z.literal("branch"),
            cases: z
              .array(
                z.strictObject({
                  read: reference,
                  compare: z.enum(["equals", "not_equals", "less_than", "greater_than", "exists"]),
                  value: constant.optional(),
                  to: name,
                }),
              )
              .min(1)
              .max(8),
            default: name.optional(),
          }),
          z.strictObject({ id: name, kind: z.literal("delay"), minutes: z.int().min(1).max(43_200) }),
          z.strictObject({ id: name, kind: z.literal("approval") }),
        ]),
      )
      .min(1)
      .max(50),
    edges: z.array(z.strictObject({ from: name, to: name })).max(100),
  })
  .refine((spec) => new TextEncoder().encode(JSON.stringify(spec)).length <= MAX_PROPOSED_FLOW_BYTES);

export type ProposedFlow = z.infer<typeof proposedFlowSchema>;

/** An App the agent may name in a proposal: its id, its name, and the methods it is known to have. */
export type FlowApp = { id: string; name: string; methods?: readonly { name: string; params: readonly string[] }[] };
