import { iconSvgProps, type IconProps } from "./iconProps";

/** A folder: a big group. After Lucide's «folder» (ISC, https://lucide.dev). */
export function FolderIcon(props: IconProps) {
  return (
    <svg {...iconSvgProps(props)}>
      <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
    </svg>
  );
}

/** One line splitting in two: a line broken into pieces. After Lucide's «split» (ISC, https://lucide.dev). */
export function SplitIcon(props: IconProps) {
  return (
    <svg {...iconSvgProps(props)}>
      <path d="M16 3h5v5" />
      <path d="M8 3H3v5" />
      <path d="M12 22v-8.3a4 4 0 0 0-1.172-2.872L3 3" />
      <path d="m15 9 6-6" />
    </svg>
  );
}

/** A struck circle: a purchase the bank annulled. After Lucide's «ban» (ISC, https://lucide.dev). */
export function BanIcon(props: IconProps) {
  return (
    <svg {...iconSvgProps(props)}>
      <circle cx="12" cy="12" r="10" />
      <path d="m4.9 4.9 14.2 14.2" />
    </svg>
  );
}

/** A bin: delete. After Lucide's «trash-2» (ISC, https://lucide.dev). */
export function TrashIcon(props: IconProps) {
  return (
    <svg {...iconSvgProps(props)}>
      <path d="M3 6h18" />
      <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
      <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
    </svg>
  );
}
