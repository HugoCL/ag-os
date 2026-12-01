import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { bootScript, contrast, loadInstallation, mix, type PresetFile, parsePreset, presetCss } from "./preset.ts";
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
  scale: unknown;
  fonts: Record<string, unknown>;
  colors: Record<"light" | "dark", Record<string, unknown>>;
};
const edit = (base: PresetFile, change: (preset: Draft) => void) => {
  const preset: Draft = JSON.parse(base.json);
  change(preset);
  return { ...base, json: JSON.stringify(preset) };
};

test("shipped presets parse and meet WCAG AA in light and dark", () => {
  for (const preset of shipped.map((file) => parsePreset(file))) {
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
    edit(base, (p) => (p.version = 3)),
    edit(base, (p) => (p.colors.light.primary = "red; background: url(https://evil.test/x)")),
    edit(base, (p) => (p.colors.dark.foreground = "#1f2131")),
    edit(base, (p) => (p.colors.light.overlay = "rgba(0, 0, 0, 0.5)")),
    edit(base, (p) => (p.colors.light.unknownRole = "#000000")),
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
  const clean: string[] = [];
  loadInstallation(shipped, undefined, (m) => clean.push(m));
  assert.deepEqual(clean, []);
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

const parsed = (preset: PresetFile) => {
  const result = parsePreset(preset);
  assert.notEqual(typeof result, "string", String(result));
  return result as Exclude<typeof result, string>;
};

test("a version 1 preset still loads, and signal falls back to primary", () => {
  const v1 = parsed(edit(shipped[1], (p) => (p.version = 1)));
  for (const colors of [v1.colors.light, v1.colors.dark]) {
    assert.equal(colors.signal, colors.primary);
    assert.equal(colors.signalForeground, colors.primaryForeground);
  }
  assert.deepEqual(v1.fonts.mono, ["Geist Mono", "ui-monospace", "Menlo", "Consolas", "monospace"]);
  const v1WithSignal = edit(shipped[1], (p) => {
    p.version = 1;
    p.colors.light.signal = "#0f6b5f";
  });
  assert.equal(typeof parsePreset(v1WithSignal), "string");
});

test("a version 1 preset keeps version 1's contrast checks and only warns on the new pairs", () => {
  const greyer = (version: number) =>
    edit(shipped[1], (p) => {
      p.version = version;
      p.colors.light.mutedForeground = "#666e6a";
    });
  const warnings: string[] = [];
  const installed = loadInstallation([greyer(1)], undefined, (m) => warnings.push(m));
  assert.deepEqual(
    installed.presets.map(({ id }) => id),
    ["andes"],
  );
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /^Theme preset andes: version 1 .*light mutedForeground\/secondary 4\.39 < 4\.5/);
  assert.doesNotMatch(warnings[0] ?? "", /skipped/);
  assert.match(String(parsePreset(greyer(2))), /^light mutedForeground\/secondary 4\.39 < 4\.5$/);
  const unreadable = edit(shipped[1], (p) => {
    p.version = 1;
    p.colors.light.mutedForeground = "#a0a8a4";
  });
  assert.match(String(parsePreset(unreadable)), /light mutedForeground\/background \d\.\d\d < 4\.5/);
});

test("version 2 takes signal and derived overrides, and computes the rest at build time", () => {
  const andes = parsed(shipped[1]);
  const { light, dark } = andes.colors;
  assert.equal(light.muted, mix(light.background, light.secondary, 0.5));
  assert.equal(light.signalSoft, mix(light.signal, light.card, 0.12));
  assert.equal(light.code, light.foreground);
  assert.equal(dark.code, mix(dark.background, "#000000", 0.5));
  assert.equal(light.codeForeground, dark.foreground);
  for (const colors of [light, dark]) {
    assert.ok(contrast(colors.input, colors.background) >= 3 && contrast(colors.input, colors.card) >= 3);
    assert.equal(colors.chart5, colors.mutedForeground);
  }
  const branded = parsed(
    edit(shipped[1], (p) => {
      Object.assign(p.colors.light, { signal: "#2548e8", muted: "#efece5" });
      Object.assign(p.colors.dark, { signal: "#86a3ff", signalForeground: "#0b1026" });
    }),
  );
  assert.equal(branded.colors.light.signal, "#2548e8");
  assert.equal(branded.colors.light.signalForeground, "#ffffff");
  assert.equal(branded.colors.light.muted, "#efece5");
  assert.equal(branded.colors.dark.signalForeground, "#0b1026");
  assert.equal(branded.colors.light.primary, "#0f6b5f");

  const agOs = parsed(shipped[0]);
  assert.equal(agOs.colors.light.signal, "#2548e8");
  assert.equal(agOs.colors.light.primary, agOs.colors.light.foreground);
  assert.equal(agOs.fonts.body[0], "Instrument Sans");
  assert.equal(agOs.radius, 0.5625);
});

test("a low-contrast signal or derived colour skips the preset and names the pair", () => {
  const warnings: string[] = [];
  const pale = edit(shipped[1], (p) => (p.colors.light.signal = "#8fd3c5"));
  const faint = { ...edit(shipped[1], (p) => (p.colors.dark.input = "#26332f")), id: "faint" };
  const installed = loadInstallation([shipped[0], pale, faint], undefined, (m) => warnings.push(m));
  assert.deepEqual(
    installed.presets.map(({ id }) => id),
    ["ag-os"],
  );
  for (const ground of ["background", "card", "secondary", "muted"])
    assert.match(warnings[0] ?? "", new RegExp(`andes skipped: .*light signal/${ground} \\d\\.\\d\\d < 4\\.5`), ground);
  assert.match(warnings[0] ?? "", /light signalForeground\/signal/);
  assert.match(warnings[1] ?? "", /faint skipped: dark input\/background \d\.\d\d < 3/);
});

test("the build emits the whole token contract per preset, and radius steps scale", () => {
  const css = presetCss(loadInstallation(shipped, undefined, () => {}));
  const blocks = css.split("}\n").filter(Boolean);
  const declared = (block: string) => new Map([...block.matchAll(/(--[\w-]+): ([^;]+);/g)].map((m) => [m[1], m[2]]));
  const colours =
    "background foreground card muted-foreground secondary border primary primary-foreground ring signal signal-foreground signal-soft muted input overlay code code-foreground code-muted destructive destructive-foreground destructive-soft success success-foreground success-soft warning warning-foreground warning-soft chart-3 chart-4 chart-5";
  const aliases =
    "card-foreground popover popover-foreground secondary-foreground accent accent-foreground sidebar sidebar-foreground sidebar-accent sidebar-border chart-1 chart-2";
  const rest =
    "font-sans font-heading font-mono text-base space-1 space-2 space-3 space-4 space-5 space-6 space-8 radius-sm radius radius-lg radius-xl radius-full shadow-float shadow-overlay";
  for (const block of blocks) {
    const vars = declared(block);
    for (const name of colours.split(" "))
      assert.match(vars.get(`--${name}`) ?? "", /^light-dark\(#[0-9a-f]{6,8}, #[0-9a-f]{6,8}\)$/, name);
    for (const name of aliases.split(" ")) assert.match(vars.get(`--${name}`) ?? "", /^var\(--[a-z-]+\)$/, name);
    for (const name of rest.split(" ")) assert.ok(vars.has(`--${name}`), name);
    assert.equal(vars.size, colours.split(" ").length + aliases.split(" ").length + rest.split(" ").length);
  }
  const [agOs, andes] = blocks.map(declared);
  assert.equal(agOs?.get("--signal"), "light-dark(#2548e8, #86a3ff)");
  assert.equal(andes?.get("--signal"), andes?.get("--primary"));
  assert.deepEqual(
    ["--radius-sm", "--radius", "--radius-lg", "--radius-xl"].map((name) => agOs?.get(name)),
    ["0.375rem", "0.5625rem", "0.75rem", "1.125rem"],
  );
  assert.deepEqual(
    ["--radius-sm", "--radius", "--radius-lg", "--radius-xl"].map((name) => andes?.get(name)),
    ["0.1667rem", "0.25rem", "0.3333rem", "0.5rem"],
  );
  assert.match(agOs?.get("--shadow-float") ?? "", /light-dark\(rgb\(20 20 15 \/ 0\.06\), transparent\)/);
  assert.match(agOs?.get("--font-mono") ?? "", /^"Geist Mono", ui-monospace/);
});

test("both fonts ship as local woff2 files with font-display swap and a licence", () => {
  const sheet = new URL("./ui/ui.css", import.meta.url);
  const css = readFileSync(sheet, "utf8");
  const faces = [...css.matchAll(/@font-face \{([^}]*)\}/g)].map((m) => m[1] ?? "");
  assert.deepEqual(
    faces.map((face) => face.match(/font-family: "([^"]+)"/)?.[1]),
    ["Instrument Sans", "Geist Mono"],
  );
  const notice = readFileSync(new URL("../NOTICE", import.meta.url), "utf8");
  for (const face of faces) {
    const src = face.match(/src: url\("([^"]+)"\) format\("woff2"\)/)?.[1] ?? "";
    assert.match(src, /^\.\.\/\.\.\/fonts\/[\w-]+\.woff2$/);
    assert.ok(readFileSync(new URL(src, sheet)).byteLength > 10_000, src);
    assert.match(face, /font-display: swap/);
    const licence = src.replace("-Variable.woff2", "-OFL.txt");
    assert.match(readFileSync(new URL(licence, sheet), "utf8"), /SIL Open Font License, Version 1\.1/);
    assert.ok(notice.includes(licence.replace("../../", "")), licence);
  }
  assert.doesNotMatch(css, /url\(["']?(https?:)?\/\//);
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
