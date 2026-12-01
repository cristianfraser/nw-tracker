import { iconSvgProps, type IconProps } from "./iconProps";

/** A parcel: a closed box seen from above a corner, a strip of tape across its lid (a delivery). */
export function PackageIcon(props: IconProps) {
  return (
    <svg {...iconSvgProps(props)}>
      <path d="M12 3 L20.5 7.5 V16.5 L12 21 L3.5 16.5 V7.5 Z" />
      <path d="M3.5 7.5 L12 12 L20.5 7.5" />
      <path d="M12 12 V21" />
      <path d="M7.75 5.25 L16.25 9.75" />
    </svg>
  );
}
