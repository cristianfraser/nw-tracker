import { iconSvgProps, type IconProps } from "./iconProps";
import { themedIcon } from "./themedIcon";

/** A half sun with rays over a horizon line, an up arrow above: the pre-market session. Lucide «sunrise». */
export const SunriseIcon = themedIcon(SunriseLine, "sunrise");

function SunriseLine(props: IconProps) {
  return (
    <svg {...iconSvgProps(props)}>
      <path d="M12 3v6m4 8a4 4 0 0 0-8 0m11.07-7.07l-1.41 1.41M2 17h2m16 0h2m0 4H2M4.93 9.93l1.41 1.41M9 6l3-3l3 3" />
    </svg>
  );
}
