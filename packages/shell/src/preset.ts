import { z } from "zod";
import { restoreTheme, themeStorageKey } from "./theme.ts";

const hex = z.string().regex(/^#[0-9a-f]{6}$/i);
const palette = z.strictObject({
  background: hex,
  foreground: hex,
  card: hex,
  mutedForeground: hex,
  secondary: hex,
  border: hex,
  primary: hex,
  primaryForeground: hex,
  ring: hex,
});
type Palette = z.infer<typeof palette>;
type Role = keyof Palette;
const roles = palette.keyof().options;
const fontStack = z
  .array(z.string().regex(/^[A-Za-z][A-Za-z0-9 -]{0,40}$/))
  .min(1)
  .max(8);
const textPairs: [Role, Role][] = [
  ["foreground", "background"],
  ["foreground", "card"],
  ["foreground", "secondary"],
  ["mutedForeground", "background"],
  ["mutedForeground", "card"],
  ["primary", "background"],
  ["primary", "card"],
  ["primary", "secondary"],
  ["primaryForeground", "primary"],
];
const focusPairs: [Role, Role][] = [
  ["ring", "background"],
  ["ring", "card"],
];

function luminance(color: string) {
  const [r = 0, g = 0, b = 0] = [1, 3, 5].map((i) => {
    const channel = Number.parseInt(color.slice(i, i + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string) {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (light + 0.05) / (dark + 0.05);
}

const presetSchema = z
  .strictObject({
    version: z.literal(1),
    name: z.string().trim().min(1).max(40),
    fonts: z.strictObject({ body: fontStack, heading: fontStack }),
    scale: z.number().min(0.875).max(1.25),
    radius: z.number().min(0).max(1.5),
    colors: z.strictObject({ light: palette, dark: palette }),
  })
  .superRefine(({ colors }, context) => {
    for (const mode of ["light", "dark"] as const) {
      for (const [pairs, minimum] of [
        [textPairs, 4.5],
        [focusPairs, 3],
      ] as const) {
        for (const [fg, bg] of pairs) {
          const ratio = contrast(colors[mode][fg], colors[mode][bg]);
          if (ratio < minimum)
            context.addIssue({ code: "custom", message: `${mode} ${fg}/${bg} ${ratio.toFixed(2)} < ${minimum}` });
        }
      }
    }
  });

export type ThemePreset = z.infer<typeof presetSchema> & { id: string };
export type PresetFile = { id: string; json: string; logo: string | undefined };
export type Installation = { defaultPreset: string; presets: [ThemePreset, ...ThemePreset[]] };

const activeLogo = /<script|<foreignObject|\bon[a-z]+\s*=|(?:href|src)\s*=\s*(?!["']?#)|url\(\s*(?!["']?#)/i;

export function parsePreset({ id, json, logo }: PresetFile): ThemePreset | string {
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
  return result.success ? { ...result.data, id } : result.error.issues.map((issue) => issue.message).join("; ");
}

export function loadInstallation(files: PresetFile[], wanted: string | undefined, warn: (message: string) => void) {
  const presets: ThemePreset[] = [];
  for (const file of files) {
    const preset = parsePreset(file);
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
const cssName = (role: Role) => `--${role.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;

export function presetCss({ defaultPreset, presets }: Installation) {
  return presets
    .map(({ id, colors, fonts: { body, heading }, scale, radius }) => {
      const declarations = [
        ...roles.map((role) => `${cssName(role)}: light-dark(${colors.light[role]}, ${colors.dark[role]})`),
        `--font-sans: ${fonts(body)}`,
        `--font-heading: ${fonts(heading)}`,
        `--text-base: ${scale}rem`,
        `--radius: ${radius}rem`,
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
