import { iconSvgProps, type IconProps } from "./iconProps";

/** An arrow pointing down and right: money coming in. After Lucide's «arrow-down-right» (ISC, https://lucide.dev). */
export function ArrowDownRightIcon(props: IconProps) {
  return (
    <svg {...iconSvgProps(props)}>
      <path d="m7 7 10 10" />
      <path d="M17 7v10H7" />
    </svg>
  );
}

/** Two opposite arrows: money moving between own accounts. After Lucide's «arrow-left-right» (ISC, https://lucide.dev). */
export function ArrowLeftRightIcon(props: IconProps) {
  return (
    <svg {...iconSvgProps(props)}>
      <path d="M8 3 4 7l4 4" />
      <path d="M4 7h16" />
      <path d="m16 21 4-4-4-4" />
      <path d="M20 17H4" />
    </svg>
  );
}

/** A turning-back arrow: spending that came back. After Lucide's «undo-2» (ISC, https://lucide.dev). */
export function ReturnArrowIcon(props: IconProps) {
  return (
    <svg {...iconSvgProps(props)}>
      <path d="M9 14 4 9l5-5" />
      <path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11" />
    </svg>
  );
}
