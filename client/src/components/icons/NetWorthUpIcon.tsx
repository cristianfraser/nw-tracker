import { useId } from "react";
import { iconSvgProps, type IconProps } from "./iconProps";
import { themedIcon } from "./themedIcon";

const TREND = "M5.7 12.4 8.2 9.9l.8 1 3.3-3.3";
const TREND_HEAD = "M10.3 7.6h2v2";

/**
 * A peso sign with a rising line (after Lucide «trending-up») as a badge on its bottom right: the
 * change in net worth. The mask cuts the peso sign back around the badge, so the two never touch.
 */
export const NetWorthUpIcon = themedIcon(NetWorthUpLine, "netWorthUp");

function NetWorthUpLine(props: IconProps) {
  const maskId = useId();
  return (
    <svg {...iconSvgProps(props, 14)}>
      <mask id={maskId} maskUnits="userSpaceOnUse" x="0" y="0" width="14" height="14">
        <rect width="14" height="14" fill="white" stroke="none" />
        <path d={TREND} stroke="black" strokeWidth="3.4" />
        <path d={TREND_HEAD} stroke="black" strokeWidth="3.4" />
      </mask>
      <g mask={`url(#${maskId})`}>
        <path d="M8.4 4.9C8.05 3.9 7.05 3.25 5.8 3.25c-1.55 0-2.7.8-2.7 2 0 2.7 5.4 1.5 5.4 4.2 0 1.25-1.15 2.1-2.7 2.1-1.3 0-2.35-.6-2.75-1.6" />
        <path d="M5.8 1.5v11" />
      </g>
      <path d={TREND} />
      <path d={TREND_HEAD} />
    </svg>
  );
}
