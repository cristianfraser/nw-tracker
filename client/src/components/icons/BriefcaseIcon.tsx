import { iconSvgProps, type IconProps } from "./iconProps";
import { themedIcon } from "./themedIcon";

/** A briefcase: work (a payslip's deductions). Lucide «briefcase». */
export const BriefcaseIcon = themedIcon(BriefcaseLine, "briefcase");

function BriefcaseLine(props: IconProps) {
  return (
    <svg {...iconSvgProps(props)}>
      <path d="M16 20V4a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16" />
      <rect width="20" height="14" x="2" y="6" rx="2" />
    </svg>
  );
}
