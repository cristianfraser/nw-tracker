import type { SVGProps } from "react";

/**
 * Shared props for the regular icons (ICONS.md): the Lucide and Tabler drawings as they ship, on
 * their 24-unit canvas with a 2 stroke in currentColor; shown at 13 to 16 px through `size`
 * (default 16). The app's own drawings (the peso signs) are on a 14-unit canvas with a 1.17 stroke (the same weight on screen):
 * pass `grid` 14. The stroke width is the drawing's, so it is not a prop. Anything shown at 12 px
 * or under has its own drawing in `pixelIcons.tsx`.
 */
export type IconProps = Omit<SVGProps<SVGSVGElement>, "children" | "strokeWidth" | "viewBox"> & { size?: number };

export function iconSvgProps({ size = 16, ...rest }: IconProps, grid: 24 | 14 = 24): SVGProps<SVGSVGElement> {
  return {
    width: size,
    height: size,
    viewBox: `0 0 ${grid} ${grid}`,
    fill: "none",
    stroke: "currentColor",
    strokeWidth: grid === 24 ? 2 : 1.17,
    strokeLinecap: "round",
    strokeLinejoin: "round",
    "aria-hidden": rest["aria-label"] ? undefined : true,
    focusable: false,
    ...rest,
  };
}
