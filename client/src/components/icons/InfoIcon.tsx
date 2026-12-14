import { iconSvgProps, type IconProps } from "./iconProps";

/** An «i» in a circle: more detail on hover / tap. Lucide «info». */
export function InfoIcon(props: IconProps) {
  return (
    <svg {...iconSvgProps(props)}>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 16v-4m0-4h.01" />
    </svg>
  );
}
