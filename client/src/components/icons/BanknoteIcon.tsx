import { iconSvgProps, type IconProps } from "./iconProps";
import { themedIcon } from "./themedIcon";

/** A banknote: money received. Lucide «banknote». */
export const BanknoteIcon = themedIcon(BanknoteLine, "banknote");

function BanknoteLine(props: IconProps) {
  return (
    <svg {...iconSvgProps(props)}>
      <rect width="20" height="12" x="2" y="6" rx="2" />
      <circle cx="12" cy="12" r="2" />
      <path d="M6 12h.01M18 12h.01" />
    </svg>
  );
}
