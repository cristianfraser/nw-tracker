import { iconSvgProps, type IconProps } from "./iconProps";

/** A line going up: the change in investments. Lucide «trending-up». */
export function TrendingUpIcon(props: IconProps) {
  return (
    <svg {...iconSvgProps(props)}>
      <path d="M16 7h6v6" />
      <path d="m22 7l-8.5 8.5l-5-5L2 17" />
    </svg>
  );
}
