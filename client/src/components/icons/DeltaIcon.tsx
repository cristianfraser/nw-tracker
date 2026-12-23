import { iconSvgProps, type IconProps } from "./iconProps";
import { themedIcon } from "./themedIcon";

/** A Δ: a change in value (the market's part, P/L). Tabler «delta», its base narrowed. */
export const DeltaIcon = themedIcon(DeltaLine, "delta");

function DeltaLine(props: IconProps) {
  return (
    <svg {...iconSvgProps(props)}>
      <path d="M5.5 20h13L12 4z" />
    </svg>
  );
}
