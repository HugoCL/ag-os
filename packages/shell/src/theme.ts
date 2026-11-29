export const themeStorageKey = "ag-os.theme";
export const themeModes = ["light", "dark", "system"] as const;
export type ThemeMode = (typeof themeModes)[number];
export type ThemeSelection = { preset: string; mode: ThemeMode };
type ThemeRoot = { dataset: Record<string, string | undefined> };

// Self-contained: the build also serializes it into the blocking boot script.
export function restoreTheme(
  read: () => string | null,
  root: ThemeRoot,
  installed: readonly string[],
  fallback: string,
): ThemeSelection {
  let saved: unknown;
  try {
    saved = JSON.parse(read() ?? "null");
  } catch {}
  const { version, preset, mode } = (saved ?? {}) as Record<string, unknown>;
  const current = version === 1;
  const selection: ThemeSelection = {
    preset: current && typeof preset === "string" && installed.includes(preset) ? preset : fallback,
    mode: current && (mode === "light" || mode === "dark" || mode === "system") ? mode : "system",
  };
  root.dataset.theme = selection.preset;
  root.dataset.mode = selection.mode;
  return selection;
}

export function saveTheme(selection: ThemeSelection, write: (value: string) => void, root: ThemeRoot) {
  root.dataset.theme = selection.preset;
  root.dataset.mode = selection.mode;
  try {
    write(JSON.stringify({ version: 1, ...selection }));
  } catch {}
}
