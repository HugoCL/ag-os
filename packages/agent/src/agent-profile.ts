import { closeSync, constants, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { checklistSpecSchema, text } from "./app-spec.ts";

const maxProfileBytes = 131_072;
const maxOperatorProfiles = 100;
const builtInDir = fileURLToPath(new URL("../profiles/", import.meta.url));

export const defaultAgentProfileId = "asistente";

const distinct = (items: readonly string[]) => new Set(items).size === items.length;
const plainText = (max: number) =>
  z
    .string()
    .max(max)
    .refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value))
    .pipe(text(max));

export const agentProfileSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/),
  version: z.int().min(1).max(1_000_000),
  name: plainText(40),
  summary: plainText(160),
  instructions: z
    .string()
    .max(4_000)
    .refine((value) => value.isWellFormed() && !/(?!\n)[\p{Cc}\p{Cf}]/u.test(value))
    .trim(),
  tools: z.array(z.enum(["displayUi", "proposeApp", "readApprovedSources"])).refine(distinct),
  sources: z
    .array(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/))
    .max(4)
    .refine(distinct),
  starters: z.array(plainText(200)).max(4),
  appStarters: z.array(checklistSpecSchema).max(4),
});

export type AgentProfile = z.infer<typeof agentProfileSchema>;

function readProfile(path: string): AgentProfile {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error();
    const bytes = Buffer.allocUnsafe(maxProfileBytes + 1);
    const count = readSync(fd, bytes);
    if (count > maxProfileBytes) throw new Error();
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, count));
    return agentProfileSchema.parse(JSON.parse(raw));
  } finally {
    closeSync(fd);
  }
}

function readDirectory(dir: string, limit: number) {
  const names = readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort();
  if (names.length > limit) throw new Error();
  return names.map((name) => readProfile(join(dir, name)));
}

export function agentProfiles(env: NodeJS.ProcessEnv = process.env): AgentProfile[] {
  const builtIn = readDirectory(builtInDir, Number.POSITIVE_INFINITY);
  const dir = env.AGOS_AGENT_PROFILES_DIR;
  if (!dir) return builtIn;
  try {
    const profiles = [...builtIn, ...readDirectory(dir, maxOperatorProfiles)];
    if (!distinct(profiles.map(({ id }) => id))) throw new Error();
    return profiles;
  } catch {
    throw new Error("AGOS_AGENT_PROFILES_DIR no contiene perfiles de agente válidos.");
  }
}
