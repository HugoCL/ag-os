import { createElement, type SVGAttributes } from "react";
import { type IconName, icons } from "./icons.ts";
import { cx } from "./state.ts";

export type { IconName };

export type IconProps = Omit<SVGAttributes<SVGSVGElement>, "name"> & {
  name: IconName;
  size?: number;
  /** Spanish accessible name. Omit when a word sits next to the icon. */
  label?: string | undefined;
};

export function Icon({ name, size = 16, label, className, ...props }: IconProps) {
  return (
    <svg
      className={cx("ag-icon", className)}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      {...props}
    >
      {icons[name].map(([tag, attributes], index) => createElement(tag, { key: index, ...attributes }))}
    </svg>
  );
}
Icon.names = Object.keys(icons) as IconName[];
