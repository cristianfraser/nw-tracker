import { iconSvgProps, type IconProps } from "./iconProps";
import { themedIcon } from "./themedIcon";

/** A half sun with rays over a horizon line, a down arrow above: the post-market session. Lucide «sunset». */
export const SunsetIcon = themedIcon(SunsetLine, "sunset");

function SunsetLine(props: IconProps) {
  return (
    <svg {...iconSvgProps(props)}>
      <path d="M12 9V3m3 3l-3 3l-3-3m7 11a4 4 0 0 0-8 0m11.07-7.07l-1.41 1.41M2 17h2m16 0h2m0 4H2M4.93 9.93l1.41 1.41" />
    </svg>
  );
}
