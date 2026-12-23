import { iconSvgProps, type IconProps } from "./iconProps";
import { themedIcon } from "./themedIcon";

/** A peso sign: the cash on hand. */
export const CashChangeIcon = themedIcon(CashChangeLine, "cashChange");

function CashChangeLine(props: IconProps) {
  return (
    <svg {...iconSvgProps(props, 14)}>
      <path d="M9.6 4.9C9.25 3.9 8.25 3.25 7 3.25c-1.55 0-2.7.8-2.7 2 0 2.7 5.4 1.5 5.4 4.2 0 1.25-1.15 2.1-2.7 2.1-1.3 0-2.35-.6-2.75-1.6" />
      <path d="M7 1.5v11" />
    </svg>
  );
}
