import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { bootScript, contrast, loadInstallation, type PresetFile, parsePreset, presetCss } from "./preset.ts";
import { restoreTheme, saveTheme } from "./theme.ts";

const file = (id: string): PresetFile => ({
  id,
  json: readFileSync(new URL(`../presets/${id}.json`, import.meta.url), "utf8"),
  logo: readFileSync(new URL(`../presets/${id}.svg`, import.meta.url), "utf8"),
});
const shipped: [PresetFile, PresetFile] = [file("ag-os"), file("andes")];
type Draft = {
  version: unknown;
  css?: unknown;
  radius: unknown;
  fonts: Record<string, unknown>;
  colors: Record<"light" | "dark", Record<string, unknown>>;
};
const edit = (base: PresetFile, change: (preset: Draft) => void) => {
  const preset: Draft = JSON.parse(base.json);
  change(preset);
  return { ...base, json: JSON.stringify(preset) };
};

test("shipped presets parse and meet WCAG AA in light and dark", () => {
  for (const preset of shipped.map(parsePreset)) {
    assert.notEqual(typeof preset, "string", String(preset));
    if (typeof preset === "string") continue;
    for (const colors of [preset.colors.light, preset.colors.dark]) {
      assert.ok(contrast(colors.foreground, colors.background) >= 4.5);
      assert.ok(contrast(colors.mutedForeground, colors.card) >= 4.5);
      assert.ok(contrast(colors.primaryForeground, colors.primary) >= 4.5);
    }
  }
  assert.equal(contrast("#000000", "#ffffff").toFixed(0), "21");
});

test("presets cannot carry bad tokens, executable or remote content", () => {
  const [base] = shipped;
  const rejected: PresetFile[] = [
    edit(base, (p) => (p.version = 2)),
    edit(base, (p) => (p.colors.light.primary = "red; background: url(https://evil.test/x)")),
    edit(base, (p) => (p.colors.dark.foreground = "#1f2131")),
    edit(base, (p) => (p.fonts.body = ['x"; } body { background: url(//evil.test)'])),
    edit(base, (p) => (p.css = "body{}")),
    edit(base, (p) => (p.radius = "1rem")),
    { ...base, json: "{" },
    { ...base, id: "../x" },
    { ...base, logo: undefined },
    { ...base, logo: "<svg><script>alert(1)</script></svg>" },
    { ...base, logo: '<svg onload="alert(1)"/>' },
    { ...base, logo: '<svg><image href="https://evil.test/a.png"/></svg>' },
  ];
  const local = '<svg><defs><linearGradient id="g"/></defs><use href="#s"/><rect fill="url(#g)"/></svg>';
  assert.notEqual(typeof parsePreset({ ...base, logo: local }), "string");
  rejected.push(
    edit(base, (p) => Object.assign(p.colors.light, { primary: "#ffffff", secondary: "#ffffff" })),
    { ...base, logo: '<svg><rect fill="url(https://evil.test/x)"/></svg>' },
  );
  for (const preset of rejected) assert.equal(typeof parsePreset(preset), "string", preset.json.slice(0, 80));
});

test("installation picks a configured default, skips invalid presets and falls back to ag-os", () => {
  const warnings: string[] = [];
  const broken = { ...shipped[0], id: "broken", json: "{}" };
  const picked = loadInstallation([...shipped, broken], "andes", (m) => warnings.push(m));
  assert.deepEqual(
    picked.presets.map(({ id }) => id),
    ["andes", "ag-os"],
  );
  assert.equal(picked.defaultPreset, "andes");
  assert.match(warnings[0] ?? "", /broken skipped/);
  assert.equal(loadInstallation(shipped, "missing", (m) => warnings.push(m)).defaultPreset, "ag-os");
  assert.match(warnings[1] ?? "", /missing is not installed/);
  assert.equal(loadInstallation(shipped, undefined, () => {}).defaultPreset, "ag-os");
  assert.throws(() => loadInstallation([broken], undefined, () => {}), /No valid theme preset/);
});

test("both presets map to the same CSS variables and only the default owns :root", () => {
  const css = presetCss(loadInstallation(shipped, "andes", () => {}));
  const blocks = css.split("}\n").filter(Boolean);
  assert.match(blocks[0] ?? "", /^:root, :root\[data-theme="andes"\]/);
  assert.match(blocks[1] ?? "", /^:root\[data-theme="ag-os"\]/);
  const names = blocks.map((block) => [...block.matchAll(/(--[\w-]+):/g)].map((m) => m[1]));
  assert.deepEqual(names[0], names[1]);
  for (const name of [
    "--background",
    "--muted-foreground",
    "--primary-foreground",
    "--ring",
    "--font-heading",
    "--radius",
  ])
    assert.ok(names[0]?.includes(name), name);
  assert.match(css, /--primary: light-dark\(#0f6b5f, #5fd4bd\)/);
  assert.match(css, /--font-sans: ui-rounded, "Avenir Next", "Segoe UI", system-ui, sans-serif/);
  assert.doesNotMatch(css, /url\(|@import/);
});

function boot(stored: string | null | Error) {
  const root = { dataset: {} as Record<string, string | undefined> };
  const localStorage = {
    getItem() {
      if (stored instanceof Error) throw stored;
      return stored;
    },
  };
  runInNewContext(bootScript(loadInstallation(shipped, undefined, () => {})), {
    localStorage,
    document: { documentElement: root },
  });
  return root.dataset;
}

test("boot script restores a saved selection before paint and falls back safely", () => {
  const saved = (selection: object) => JSON.stringify({ version: 1, ...selection });
  assert.deepEqual(boot(saved({ preset: "andes", mode: "dark" })), { theme: "andes", mode: "dark" });
  assert.deepEqual(boot(null), { theme: "ag-os", mode: "system" });
  assert.deepEqual(boot("not json"), { theme: "ag-os", mode: "system" });
  assert.deepEqual(boot(new Error("SecurityError")), { theme: "ag-os", mode: "system" });
  assert.deepEqual(boot(JSON.stringify({ version: 2, preset: "andes", mode: "dark" })), {
    theme: "ag-os",
    mode: "system",
  });
  assert.deepEqual(boot(saved({ preset: "removed", mode: "light" })), { theme: "ag-os", mode: "light" });
  assert.deepEqual(boot(saved({ preset: "andes", mode: "sepia" })), { theme: "andes", mode: "system" });
  assert.deepEqual(boot("42"), { theme: "ag-os", mode: "system" });
});

test("saved selection round-trips through storage", () => {
  const root = { dataset: {} as Record<string, string | undefined> };
  let stored: string | null = null;
  saveTheme({ preset: "andes", mode: "light" }, (value) => (stored = value), root);
  assert.deepEqual(root.dataset, { theme: "andes", mode: "light" });
  const fresh = { dataset: {} };
  assert.deepEqual(
    restoreTheme(() => stored, fresh, ["ag-os", "andes"], "ag-os"),
    { preset: "andes", mode: "light" },
  );
  saveTheme(
    { preset: "ag-os", mode: "dark" },
    () => {
      throw new Error("QuotaExceededError");
    },
    root,
  );
  assert.deepEqual(root.dataset, { theme: "ag-os", mode: "dark" });
});
