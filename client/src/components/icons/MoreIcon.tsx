import { iconSvgProps, type IconProps } from "./iconProps";

/** Three horizontal dots: more actions. Lucide «more-horizontal». */
export function MoreIcon(props: IconProps) {
  return (
    <svg {...iconSvgProps(props)}>
      <circle cx="12" cy="12" r="1" />
      <circle cx="19" cy="12" r="1" />
      <circle cx="5" cy="12" r="1" />
    </svg>
  );
}
