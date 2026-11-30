declare module "virtual:ag-os-theme" {
  type Brand = { id: string; name: string; logo: string; swatches: readonly string[] };
  export const defaultPreset: string;
  export const presets: readonly [Brand, ...Brand[]];
}
