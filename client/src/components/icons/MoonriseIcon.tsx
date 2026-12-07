import { iconSvgProps, type IconProps } from "./iconProps";

/** A crescent rising over a horizon line: the post-market session. */
export function MoonriseIcon(props: IconProps) {
  return (
    <svg {...iconSvgProps(props)}>
      <path d="M17.5 13.5A6 6 0 1 1 10 6a4.75 4.75 0 0 0 7.5 7.5Z" />
      <line x1="3" y1="20" x2="21" y2="20" />
    </svg>
  );
}
