import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
