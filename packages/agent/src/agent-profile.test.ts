import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { agentProfileSchema, agentProfiles, defaultAgentProfileId } from "./agent-profile.ts";

const profile = {
  id: "inventario",
  version: 1,
  name: "Inventario",
  summary: "Responde sobre el inventario de la bodega.",
  instructions: "Cita la fuente de cada dato.",
  tools: ["readApprovedSources"],
  sources: ["north", "south"],
  starters: ["¿Cuántas cajas quedan?"],
  appStarters: [{ version: 1, kind: "checklist", title: "Conteo", items: ["Pasillo 1"] }],
};

test("an Agent profile is strict and bounded", () => {
  assert.deepEqual(agentProfileSchema.parse(profile), profile);
  assert.equal(agentProfileSchema.safeParse({ ...profile, instructions: "" }).success, true);
  for (const changes of [
    { id: "Con Espacios" },
    { id: "x".repeat(65) },
    { version: 0 },
    { version: 1.5 },
    { name: "x".repeat(41) },
    { summary: "x".repeat(161) },
    { instructions: "x".repeat(4001) },
    { tools: ["runShell"] },
    { tools: ["displayUi", "displayUi"] },
    { sources: ["a", "b", "c", "d", "e"] },
    { sources: ["https://remote.example"] },
    { sources: ["north", "north"] },
    { starters: ["x".repeat(201)] },
    { starters: ["a", "b", "c", "d", "e"] },
    { appStarters: Array(5).fill(profile.appStarters[0]) },
    { appStarters: [{ ...profile.appStarters[0], grants: ["NETWORK"] }] },
    { grants: ["NETWORK"] },
    { model: "other" },
  ]) {
    assert.equal(agentProfileSchema.safeParse({ ...profile, ...changes }).success, false, JSON.stringify(changes));
  }
  const { tools: _, ...missing } = profile;
  assert.equal(agentProfileSchema.safeParse(missing).success, false);
});

test("profile text limits count the raw value, so boundary whitespace cannot hide extra length", () => {
  const limits = { name: 40, summary: 160, starters: 200, instructions: 4_000 } as const;
  for (const [field, max] of Object.entries(limits)) {
    const wrap = (value: string) => ({ [field]: field === "starters" ? [value] : value });
    const exact = "x".repeat(max);
    const padded = [` ${exact}`, `${exact} `, ` ${exact} `, `${exact}\u00a0`, `\u3000${exact}`];
    if (field === "instructions") padded.push(`${exact}\n`, `\n${exact}\n`);
    const accepted = agentProfileSchema.safeParse({ ...profile, ...wrap(exact) });
    assert.equal(accepted.success, true, `${field} at the limit`);
    for (const value of padded) {
      assert.equal(
        agentProfileSchema.safeParse({ ...profile, ...wrap(value) }).success,
        false,
        `${field} ${JSON.stringify(value.slice(-3))}`,
      );
    }
    const short = agentProfileSchema.parse({ ...profile, ...wrap(" ok ") });
    assert.equal(field === "starters" ? short.starters[0] : short[field as "name"], "ok");
  }
});

test("profile text refuses control and format characters, and instructions keep only newlines", () => {
  const unsafe = ["A\tB", "A\u0007B", "A\u200bB", "A\u202eB", "A\ufeffB", "\tA", "A\ufeff"];
  for (const value of unsafe) {
    for (const changes of [{ name: value }, { summary: value }, { starters: [value] }, { instructions: value }]) {
      assert.equal(agentProfileSchema.safeParse({ ...profile, ...changes }).success, false, JSON.stringify(changes));
    }
  }
  for (const changes of [{ name: "A\nB" }, { summary: "A\nB" }, { starters: ["A\nB"] }, { instructions: "A\rB" }]) {
    assert.equal(agentProfileSchema.safeParse({ ...profile, ...changes }).success, false, JSON.stringify(changes));
  }
  assert.equal(
    agentProfileSchema.safeParse({ ...profile, instructions: "Cita la fuente.\nNo inventes datos." }).success,
    true,
  );
});

test("built-in profiles include the default asistente, which adds no guidance and keeps every tool", () => {
  const profiles = agentProfiles({});
  assert.deepEqual(
    profiles.map(({ id }) => id),
    ["asistente", "fuentes", "listas"],
  );
  const asistente = profiles.find(({ id }) => id === defaultAgentProfileId);
  assert.equal(asistente?.instructions, "");
  assert.deepEqual(asistente?.tools, ["displayUi", "proposeApp", "readApprovedSources"]);
  assert.ok((profiles.find(({ id }) => id === "listas")?.appStarters.length ?? 0) > 0);
});

test("operator profiles load from AGOS_AGENT_PROFILES_DIR and a malformed file fails closed", (t) => {
  const dir = mkdtempSync(join(homedir(), ".agos-profiles-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "inventario.json"), JSON.stringify(profile));
  writeFileSync(join(dir, "notas.txt"), "no es un perfil");
  const env = { AGOS_AGENT_PROFILES_DIR: dir };
  assert.deepEqual(
    agentProfiles(env).map(({ id }) => id),
    ["asistente", "fuentes", "listas", "inventario"],
  );
  const rejected = /^Error: AGOS_AGENT_PROFILES_DIR no contiene perfiles de agente válidos\.$/;
  for (const content of [
    "{",
    JSON.stringify({ ...profile, grants: ["NETWORK"] }),
    JSON.stringify({ ...profile, id: "asistente" }),
    JSON.stringify(profile).padEnd(131_073, " "),
    Buffer.from([0xff, 0xfe]),
  ]) {
    writeFileSync(join(dir, "zz-roto.json"), content);
    assert.throws(() => agentProfiles(env), rejected);
  }
  rmSync(join(dir, "zz-roto.json"));
  for (let index = 0; index < 100; index++) {
    writeFileSync(join(dir, `p${index}.json`), JSON.stringify({ ...profile, id: `p${index}` }));
  }
  assert.throws(() => agentProfiles(env), rejected);
  assert.throws(() => agentProfiles({ AGOS_AGENT_PROFILES_DIR: join(dir, "missing") }), rejected);
});

test("the loader reads only regular files and refuses a symlink or a FIFO without blocking", (t) => {
  const root = mkdtempSync(join(homedir(), ".agos-profiles-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "perfiles");
  mkdirSync(dir);
  const outside = join(root, "fuera.json");
  writeFileSync(outside, JSON.stringify(profile));
  const env = { AGOS_AGENT_PROFILES_DIR: dir };
  const rejected = /^Error: AGOS_AGENT_PROFILES_DIR no contiene perfiles de agente válidos\.$/;
  writeFileSync(join(dir, "inventario.json"), JSON.stringify(profile));
  assert.deepEqual(agentProfiles(env).at(-1)?.id, "inventario");
  rmSync(join(dir, "inventario.json"));
  symlinkSync(outside, join(dir, "inventario.json"));
  assert.throws(() => agentProfiles(env), rejected);
  rmSync(join(dir, "inventario.json"));
  execFileSync("mkfifo", [join(dir, "inventario.json")]);
  assert.throws(() => agentProfiles(env), rejected);
});
