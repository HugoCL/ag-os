import { useId } from "react";
import { type ThemeMode, type ThemeSelection, themeModes } from "../theme.ts";
import { Icon } from "./icon";
import { cx } from "./state.ts";

const modeLabels: Record<ThemeMode, string> = { light: "Claro", dark: "Oscuro", system: "Sistema" };

export type ThemeSettingsProps = {
  /** `swatches` are CSS colours, usually `background`, `secondary`, `primary` and `signal`. */
  presets: ReadonlyArray<{ id: string; name: string; swatches?: readonly string[] }>;
  preset: string;
  mode?: ThemeMode;
  onChange?: (selection: ThemeSelection) => void;
  className?: string;
};

/** The body of Configuración: pick a Theme preset and light, dark or system mode. */
export function ThemeSettings({ presets, preset, mode = "system", onChange, className }: ThemeSettingsProps) {
  const id = useId();
  const emit = (next: Partial<ThemeSelection>) => onChange?.({ preset, mode, ...next });
  return (
    <div className={cx("ag-theme-settings", className)}>
      <fieldset className="ag-fieldset">
        <legend className="ag-label">Tema</legend>
        <div className="ag-preset-grid">
          {presets.map((option) => (
            <label key={option.id} className="ag-preset" data-checked={option.id === preset || undefined}>
              <input
                type="radio"
                name={`${id}-preset`}
                checked={option.id === preset}
                onChange={() => emit({ preset: option.id })}
              />
              <span className="ag-preset-swatches" aria-hidden="true">
                {option.swatches?.map((color, index) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: swatches are a fixed list of roles, and two roles may share a colour.
                  <span key={index} style={{ background: color }} />
                ))}
              </span>
              <span className="ag-preset-name">
                {option.name}
                {option.id === preset ? <Icon name="check" size={14} /> : null}
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset className="ag-fieldset">
        <legend className="ag-label">Apariencia</legend>
        <div className="ag-segment">
          {themeModes.map((value) => (
            <label key={value}>
              <input type="radio" name={`${id}-mode`} checked={mode === value} onChange={() => emit({ mode: value })} />
              {modeLabels[value]}
            </label>
          ))}
        </div>
      </fieldset>
    </div>
  );
}
