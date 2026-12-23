import { iconSvgProps, type IconProps } from "./iconProps";
import { themedIcon } from "./themedIcon";

/** An arrow pointing up and right: a title that opens its own page. Lucide «arrow-up-right», its tail turned 1° clockwise for the eye. */
export const ArrowUpRightIcon = themedIcon(ArrowUpRightLine, "arrowUpRight");

function ArrowUpRightLine(props: IconProps) {
  return (
    <svg {...iconSvgProps(props)}>
      <path d="M7 7h10v10M6.83 16.82 17 7" />
    </svg>
  );
}
