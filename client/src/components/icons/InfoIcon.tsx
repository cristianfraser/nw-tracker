import { iconSvgProps, type IconProps } from "./iconProps";
import { themedIcon } from "./themedIcon";

/** An «i» in a circle: more detail on hover / tap. Lucide «info». */
export const InfoIcon = themedIcon(InfoLine, "info");

function InfoLine(props: IconProps) {
  return (
    <svg {...iconSvgProps(props)}>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 16v-4m0-4h.01" />
    </svg>
  );
}
