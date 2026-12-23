import { iconSvgProps, type IconProps } from "./iconProps";
import { themedIcon } from "./themedIcon";

/** A folder: a big group. Lucide «folder». */
export const FolderIcon = themedIcon(FolderLine, "folder");

function FolderLine(props: IconProps) {
  return (
    <svg {...iconSvgProps(props)}>
      <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
    </svg>
  );
}

/** One line splitting in two: a line broken into pieces. Lucide «split». */
export const SplitIcon = themedIcon(SplitLine, "split");

function SplitLine(props: IconProps) {
  return (
    <svg {...iconSvgProps(props)}>
      <path d="M16 3h5v5M8 3H3v5" />
      <path d="M12 22v-8.3a4 4 0 0 0-1.172-2.872L3 3m12 6l6-6" />
    </svg>
  );
}

/** A struck circle: a purchase the bank annulled. Lucide «ban». */
export const BanIcon = themedIcon(BanLine, "ban");

function BanLine(props: IconProps) {
  return (
    <svg {...iconSvgProps(props)}>
      <circle cx="12" cy="12" r="10" />
      <path d="M4.929 4.929L19.07 19.071" />
    </svg>
  );
}

/** A bin: delete. Tabler «trash». */
export const TrashIcon = themedIcon(TrashLine, "trash");

function TrashLine(props: IconProps) {
  return (
    <svg {...iconSvgProps(props)}>
      <path d="M4 7h16m-10 4v6m4-6v6M5 7l1 12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2l1-12M9 7V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v3" />
    </svg>
  );
}
