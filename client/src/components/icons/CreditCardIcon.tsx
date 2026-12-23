import { iconSvgProps, type IconProps } from "./iconProps";
import { themedIcon } from "./themedIcon";

/** A payment card. Lucide «credit-card». */
export const CreditCardIcon = themedIcon(CreditCardLine, "creditCard");

function CreditCardLine(props: IconProps) {
  return (
    <svg {...iconSvgProps(props)}>
      <rect width="20" height="14" x="2" y="5" rx="2" />
      <path d="M2 10h20M6 14h2" />
    </svg>
  );
}
