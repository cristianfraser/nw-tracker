import { iconSvgProps, type IconProps } from "./iconProps";

/** A Δ: a change in value (the market's part, P/L). Tabler «delta», its base narrowed. */
export function DeltaIcon(props: IconProps) {
  return (
    <svg {...iconSvgProps(props)}>
      <path d="M5.5 20h13L12 4z" />
    </svg>
  );
}
