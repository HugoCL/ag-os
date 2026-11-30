import { z } from "zod";
import { restoreTheme, themeStorageKey } from "./theme.ts";

const hex = z.string().regex(/^#[0-9a-f]{6}$/i);
const roles = {
  background: hex,
  foreground: hex,
  card: hex,
  mutedForeground: hex,
  secondary: hex,
  border: hex,
  primary: hex,
  primaryForeground: hex,
  ring: hex,
};
// Version 2 roles. Each falls back to a default derived from the roles above.
const optionalRoles = {
  signal: hex,
  signalForeground: hex,
  signalSoft: hex,
  muted: hex,
  input: hex,
  overlay: z.string().regex(/^#[0-9a-f]{8}$/i),
  code: hex,
  codeForeground: hex,
  codeMuted: hex,
  destructive: hex,
  destructiveForeground: hex,
  destructiveSoft: hex,
  success: hex,
  successForeground: hex,
  successSoft: hex,
  warning: hex,
  warningForeground: hex,
  warningSoft: hex,
  chart3: hex,
  chart4: hex,
  chart5: hex,
};
type BaseRole = keyof typeof roles;
type DerivedRole = keyof typeof optionalRoles;
type Role = BaseRole | DerivedRole;
type Palette = Record<Role, string>;
type ComputedRole =
  | "signal"
  | "signalForeground"
  | "signalSoft"
  | "muted"
  | "input"
  | "code"
  | "codeForeground"
  | "codeMuted"
  | "chart5";
type Mode = "light" | "dark";
const paletteV1 = z.strictObject(roles);
const paletteV2 = z.strictObject({ ...roles, ...z.strictObject(optionalRoles).partial().shape });
const fontStack = z
  .array(z.string().regex(/^[A-Za-z][A-Za-z0-9 -]{0,40}$/))
  .min(1)
  .max(8);
const common = {
  name: z.string().trim().min(1).max(40),
  scale: z.number().min(0.875).max(1.25),
  radius: z.number().min(0).max(1.5),
};
const presetSchema = z.discriminatedUnion("version", [
  z.strictObject({
    ...common,
    version: z.literal(1),
    fonts: z.strictObject({ body: fontStack, heading: fontStack }),
    colors: z.strictObject({ light: paletteV1, dark: paletteV1 }),
  }),
  z.strictObject({
    ...common,
    version: z.literal(2),
    fonts: z.strictObject({ body: fontStack, heading: fontStack, mono: fontStack.optional() }),
    colors: z.strictObject({ light: paletteV2, dark: paletteV2 }),
  }),
]);

// Precise's status and chart colours. They read on any light or dark ground that passes the checks below.
const fixed: Record<Mode, Record<Exclude<DerivedRole, ComputedRole>, string>> = {
  light: {
    overlay: "#00000080",
    destructive: "#b3261e",
    destructiveForeground: "#ffffff",
    destructiveSoft: "#f9e7e3",
    success: "#0b6b73",
    successForeground: "#ffffff",
    successSoft: "#dcefee",
    warning: "#8a5300",
    warningForeground: "#ffffff",
    warningSoft: "#f6e9cf",
    chart3: "#b4541a",
    chart4: "#0e7c86",
  },
  dark: {
    overlay: "#00000080",
    destructive: "#ff9c8f",
    destructiveForeground: "#3b0a06",
    destructiveSoft: "#3a1d1a",
    success: "#6fd6cf",
    successForeground: "#04282a",
    successSoft: "#14302f",
    warning: "#f2c264",
    warningForeground: "#2e1c00",
    warningSoft: "#352a12",
    chart3: "#f0a070",
    chart4: "#5ccfd6",
  },
};
const defaultMono = ["Geist Mono", "ui-monospace", "Menlo", "Consolas", "monospace"];

const channels = (color: string) => [1, 3, 5].map((i) => Number.parseInt(color.slice(i, i + 2), 16));
/** `weight` of `a` over `b`, per sRGB channel. */
export function mix(a: string, b: string, weight: number) {
  const [x, y] = [channels(a), channels(b)];
  return `#${x
    .map((channel, i) =>
      Math.round(channel * weight + (y[i] ?? 0) * (1 - weight))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

function luminance(color: string) {
  const [r = 0, g = 0, b = 0] = channels(color).map((value) => {
    const channel = value / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string) {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (light + 0.05) / (dark + 0.05);
}

type Given = Record<BaseRole, string> & { [role in DerivedRole]?: string | undefined };
const derivedRoles = Object.keys(optionalRoles) as DerivedRole[];

function derive(mode: Mode, given: Given, dark: Given): Palette {
  const signal = given.signal ?? given.primary;
  let input = given.border;
  for (let step = 1; step <= 20 && Math.min(contrast(input, given.background), contrast(input, given.card)) < 3; step++)
    input = mix(given.foreground, given.border, step / 20);
  const palette: Palette = {
    ...given,
    ...fixed[mode],
    signal,
    signalForeground: given.primaryForeground,
    signalSoft: mix(signal, given.card, mode === "light" ? 0.12 : 0.16),
    muted: mix(given.background, given.secondary, 0.5),
    input,
    // Code is a dark block in both modes: the light ink, or a ground deeper than the dark page.
    code: mode === "light" ? given.foreground : mix(dark.background, "#000000", 0.5),
    codeForeground: dark.foreground,
    codeMuted: dark.mutedForeground,
    chart5: given.mutedForeground,
  };
  for (const role of derivedRoles) palette[role] = given[role] ?? palette[role];
  return palette;
}

// [text or mark, grounds it must read on, minimum ratio], as in the prototype's build.mjs.
const grounds: Role[] = ["background", "card", "secondary", "muted"];
const pairs: [Role, Role[], number][] = [
  ["foreground", [...grounds, "signalSoft"], 4.5],
  ["mutedForeground", grounds, 4.5],
  ["signal", grounds, 4.5],
  ["primary", ["background", "card", "secondary"], 4.5],
  ["primaryForeground", ["primary"], 4.5],
  ["signalForeground", ["signal"], 4.5],
  ["codeForeground", ["code"], 4.5],
  ["codeMuted", ["code"], 4.5],
  ...(["destructive", "success", "warning"] as const).flatMap((status): [Role, Role[], number][] => [
    [status, ["background", "card", "muted", `${status}Soft`], 4.5],
    [`${status}Foreground`, [status], 4.5],
  ]),
  ["input", ["background", "card"], 3],
  ["ring", ["background", "card", "secondary"], 3],
  ...(["chart3", "chart4", "chart5"] as const).map((chart): [Role, Role[], number] => [
    chart,
    ["background", "card"],
    3,
  ]),
];
// The pairs version 1 checked. A version 1 file cannot set the derived colours, so the other pairs only warn for it.
const versionOnePairs = new Set([
  "foreground/background",
  "foreground/card",
  "foreground/secondary",
  "mutedForeground/background",
  "mutedForeground/card",
  "primary/background",
  "primary/card",
  "primary/secondary",
  "primaryForeground/primary",
  "ring/background",
  "ring/card",
]);

export type ThemePreset = {
  id: string;
  name: string;
  fonts: { body: string[]; heading: string[]; mono: string[] };
  scale: number;
  radius: number;
  colors: Record<Mode, Palette>;
};
export type PresetFile = { id: string; json: string; logo: string | undefined };
export type Installation = { defaultPreset: string; presets: [ThemePreset, ...ThemePreset[]] };

const activeLogo = /<script|<foreignObject|\bon[a-z]+\s*=|(?:href|src)\s*=\s*(?!["']?#)|url\(\s*(?!["']?#)/i;

export function parsePreset({ id, json, logo }: PresetFile, warn?: (message: string) => void): ThemePreset | string {
  if (!/^[a-z0-9-]{1,32}$/.test(id)) return "invalid id";
  if (logo === undefined) return `missing ${id}.svg`;
  if (activeLogo.test(logo)) return `${id}.svg has scripts or external references`;
  let input: unknown;
  try {
    input = JSON.parse(json);
  } catch {
    return "invalid JSON";
  }
  const result = presetSchema.safeParse(input);
  if (!result.success) return result.error.issues.map((issue) => issue.message).join("; ");
  const { version, name, fonts, scale, radius, colors } = result.data;
  const preset: ThemePreset = {
    id,
    name,
    fonts: { body: fonts.body, heading: fonts.heading, mono: ("mono" in fonts && fonts.mono) || defaultMono },
    scale,
    radius,
    colors: { light: derive("light", colors.light, colors.dark), dark: derive("dark", colors.dark, colors.dark) },
  };
  const failures = (["light", "dark"] as const).flatMap((mode) =>
    pairs.flatMap(([fg, backgrounds, minimum]) =>
      backgrounds.flatMap((bg) => {
        const ratio = contrast(preset.colors[mode][fg], preset.colors[mode][bg]);
        const pair = `${fg}/${bg}`;
        return ratio < minimum ? [{ pair, message: `${mode} ${pair} ${ratio.toFixed(2)} < ${minimum}` }] : [];
      }),
    ),
  );
  const rejected = version === 1 ? failures.filter(({ pair }) => versionOnePairs.has(pair)) : failures;
  if (rejected.length) return rejected.map(({ message }) => message).join("; ");
  if (failures.length)
    warn?.(`version 1 loads, but version 2 would reject ${failures.map(({ message }) => message).join("; ")}`);
  return preset;
}

export function loadInstallation(files: PresetFile[], wanted: string | undefined, warn: (message: string) => void) {
  const presets: ThemePreset[] = [];
  for (const file of files) {
    const preset = parsePreset(file, (message) => warn(`Theme preset ${file.id}: ${message}`));
    if (typeof preset === "string") warn(`Theme preset ${file.id} skipped: ${preset}`);
    else presets.push(preset);
  }
  const fallback = presets.find(({ id }) => id === "ag-os") ?? presets[0];
  if (!fallback) throw new Error("No valid theme preset is installed.");
  const chosen = presets.find(({ id }) => id === (wanted || fallback.id));
  if (!chosen) warn(`Theme preset ${wanted} is not installed; using ${fallback.id}.`);
  const first = chosen ?? fallback;
  return {
    defaultPreset: first.id,
    presets: [first, ...presets.filter((preset) => preset !== first).sort((a, b) => a.name.localeCompare(b.name))],
  } satisfies Installation;
}

const genericFonts = new Set([
  "system-ui",
  "ui-sans-serif",
  "ui-serif",
  "ui-monospace",
  "ui-rounded",
  "sans-serif",
  "serif",
  "monospace",
]);
const fonts = (stack: string[]) => stack.map((font) => (genericFonts.has(font) ? font : `"${font}"`)).join(", ");
const cssName = (role: string) => `--${role.replace(/[A-Z]|\d+/g, (part) => `-${part.toLowerCase()}`)}`;
const colorRoles = [...Object.keys(roles), ...Object.keys(optionalRoles)] as Role[];
const aliases = {
  "card-foreground": "foreground",
  popover: "card",
  "popover-foreground": "foreground",
  "secondary-foreground": "foreground",
  accent: "secondary",
  "accent-foreground": "foreground",
  sidebar: "background",
  "sidebar-foreground": "foreground",
  "sidebar-accent": "secondary",
  "sidebar-border": "border",
  "chart-1": "signal",
  "chart-2": "foreground",
};
const space = { 1: 0.25, 2: 0.5, 3: 0.75, 4: 1, 5: 1.25, 6: 1.5, 8: 2 };
// light-dark() takes colours only, so each shadow layer switches its colour and the other mode's layers go transparent.
const shadow = (light: string[], dark: string[]) =>
  [
    ...light.map((layer) => layer.replace(/(rgb\(.*\))/, "light-dark($1, transparent)")),
    ...dark.map((layer) => layer.replace(/(rgb\(.*\))/, "light-dark(transparent, $1)")),
  ].join(", ");
const shadows = {
  float: shadow(
    ["0 1px 2px rgb(20 20 15 / 0.06)", "0 10px 28px -8px rgb(20 20 15 / 0.16)"],
    ["0 0 0 1px rgb(255 255 255 / 0.05)", "0 16px 40px -10px rgb(0 0 0 / 0.7)"],
  ),
  overlay: shadow(
    ["0 2px 6px rgb(20 20 15 / 0.08)", "0 24px 56px -12px rgb(20 20 15 / 0.28)"],
    ["0 0 0 1px rgb(255 255 255 / 0.06)", "0 24px 56px -12px rgb(0 0 0 / 0.8)"],
  ),
};
const rem = (value: number) => `${Number(value.toFixed(4))}rem`;

export function presetCss({ defaultPreset, presets }: Installation) {
  return presets
    .map(({ id, colors, fonts: { body, heading, mono }, scale, radius }) => {
      const declarations = [
        ...colorRoles.map((role) => `${cssName(role)}: light-dark(${colors.light[role]}, ${colors.dark[role]})`),
        ...Object.entries(aliases).map(([alias, role]) => `--${alias}: var(${cssName(role)})`),
        `--font-sans: ${fonts(body)}`,
        `--font-heading: ${fonts(heading)}`,
        `--font-mono: ${fonts(mono)}`,
        `--text-base: ${scale}rem`,
        ...Object.entries(space).map(([step, value]) => `--space-${step}: ${rem(value)}`),
        `--radius-sm: ${rem((radius * 2) / 3)}`,
        `--radius: ${rem(radius)}`,
        `--radius-lg: ${rem((radius * 4) / 3)}`,
        `--radius-xl: ${rem(radius * 2)}`,
        "--radius-full: 999px",
        `--shadow-float: ${shadows.float}`,
        `--shadow-overlay: ${shadows.overlay}`,
      ];
      return `${id === defaultPreset ? ":root, " : ""}:root[data-theme="${id}"] {\n  ${declarations.join(";\n  ")};\n}\n`;
    })
    .join("");
}

export function bootScript({ defaultPreset, presets }: Installation) {
  const args = [
    `() => localStorage.getItem(${JSON.stringify(themeStorageKey)})`,
    "document.documentElement",
    JSON.stringify(presets.map(({ id }) => id)),
    JSON.stringify(defaultPreset),
  ];
  return `(${restoreTheme})(${args.join(", ")});\n`;
}
