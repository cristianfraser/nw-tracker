import { iconSvgProps, type IconProps } from "./iconProps";

/** An arrow pointing down and right: money coming in. Lucide «arrow-down-right». */
export function ArrowDownRightIcon(props: IconProps) {
  return (
    <svg {...iconSvgProps(props)}>
      <path d="m7 7l10 10m0-10v10H7" />
    </svg>
  );
}

/** Two opposite arrows: money moving between own accounts. Lucide «arrow-left-right». */
export function ArrowLeftRightIcon(props: IconProps) {
  return (
    <svg {...iconSvgProps(props)}>
      <path d="M8 3L4 7l4 4M4 7h16m-4 14l4-4l-4-4m4 4H4" />
    </svg>
  );
}

/** A turning-back arrow: spending that came back. Tabler «arrow-back-up». */
export function ReturnArrowIcon(props: IconProps) {
  return (
    <svg {...iconSvgProps(props)}>
      <path d="m9 14l-4-4l4-4" />
      <path d="M5 10h11a4 4 0 1 1 0 8h-1" />
    </svg>
  );
}
