import { iconSvgProps, type IconProps } from "./iconProps";
import { themedIcon } from "./themedIcon";

/** A crescent moon: the overnight session, and the off-hours prices toggle. Lucide «moon». */
export const MoonIcon = themedIcon(MoonLine, "moon");

function MoonLine(props: IconProps) {
  return (
    <svg {...iconSvgProps(props)}>
      <path d="M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401" />
    </svg>
  );
}
