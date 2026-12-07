import { iconSvgProps, type IconProps } from "./iconProps";

/** A half sun with rays over a horizon line, an up arrow above: the pre-market session. */
export function SunriseIcon(props: IconProps) {
  return (
    <svg {...iconSvgProps(props)}>
      <path d="M7 18a5 5 0 0 1 10 0" />
      <line x1="3" y1="18" x2="21" y2="18" />
      <line x1="4.5" y1="13.5" x2="6" y2="14.5" />
      <line x1="19.5" y1="13.5" x2="18" y2="14.5" />
      <line x1="12" y1="2.5" x2="12" y2="9" />
      <polyline points="9.5 5 12 2.5 14.5 5" />
    </svg>
  );
}
