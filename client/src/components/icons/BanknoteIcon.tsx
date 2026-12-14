import { iconSvgProps, type IconProps } from "./iconProps";

/** A banknote: money received. Lucide «banknote». */
export function BanknoteIcon(props: IconProps) {
  return (
    <svg {...iconSvgProps(props)}>
      <rect width="20" height="12" x="2" y="6" rx="2" />
      <circle cx="12" cy="12" r="2" />
      <path d="M6 12h.01M18 12h.01" />
    </svg>
  );
}
