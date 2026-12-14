import { iconSvgProps, type IconProps } from "./iconProps";

/** A page of a calendar: a day. Tabler «calendar». */
export function CalendarIcon(props: IconProps) {
  return (
    <svg {...iconSvgProps(props)}>
      <path d="M4 7a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2zm12-4v4M8 3v4m-4 4h16" />
    </svg>
  );
}
