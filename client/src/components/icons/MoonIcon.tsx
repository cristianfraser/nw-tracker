import { iconSvgProps, type IconProps } from "./iconProps";

/** A crescent moon: the overnight session, and the off-hours prices toggle. */
export function MoonIcon(props: IconProps) {
  return (
    <svg {...iconSvgProps(props)}>
      <path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5Z" />
    </svg>
  );
}
