import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import { bootScript, loadInstallation, presetCss } from "./src/preset.ts";

const presetDir = new URL("./presets/", import.meta.url);
const moduleId = "virtual:ag-os-theme";
const cssId = "virtual:ag-os-theme.css";
// The colours a preset card in Configuración shows, so a person recognises it before choosing.
const swatchRoles = ["background", "secondary", "primary", "signal"] as const;

function theme(): Plugin {
  const files = readdirSync(presetDir)
    .filter((file) => file.endsWith(".json"))
    .map((file) => {
      const id = file.slice(0, -".json".length);
      const logo = new URL(`${id}.svg`, presetDir);
      return {
        id,
        json: readFileSync(new URL(file, presetDir), "utf8"),
        logo: existsSync(logo) ? readFileSync(logo, "utf8") : undefined,
      };
    });
  const installation = loadInstallation(files, process.env.AGOS_SHELL_THEME, (message) => console.warn(message));
  let base = "/";
  return {
    name: "ag-os-theme",
    configResolved(config) {
      base = config.base;
    },
    resolveId: (id) => (id === moduleId || id === cssId ? `\0${id}` : undefined),
    load(id) {
      if (id === `\0${cssId}`) return presetCss(installation);
      if (id !== `\0${moduleId}`) return;
      const { defaultPreset, presets } = installation;
      const logos = presets.map(
        ({ id }, i) =>
          `import logo${i} from ${JSON.stringify(`${fileURLToPath(new URL(`${id}.svg`, presetDir))}?url`)};`,
      );
      const brands = presets.map(
        ({ id, name, colors }, i) =>
          `{ id: ${JSON.stringify(id)}, name: ${JSON.stringify(name)}, logo: logo${i}, swatches: ${JSON.stringify(
            swatchRoles.map((role) => `light-dark(${colors.light[role]}, ${colors.dark[role]})`),
          )} }`,
      );
      return `${logos.join("\n")}\nexport const defaultPreset = ${JSON.stringify(defaultPreset)};\nexport const presets = [${brands.join(", ")}];\n`;
    },
    transformIndexHtml: () => [
      { tag: "script", attrs: { src: `${base}assets/theme-boot.js` }, injectTo: "head-prepend" },
    ],
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "assets/theme-boot.js", source: bootScript(installation) });
    },
  };
}

export default defineConfig({ base: "/shell/", build: { assetsInlineLimit: 0 }, plugins: [theme()] });
