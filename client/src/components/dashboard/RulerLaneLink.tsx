import type { CSSProperties, ReactNode } from "react";
import { Link } from "react-router-dom";
import type { UpcomingTimelineLaneDto } from "../../types";
import { Tooltip } from "../ui/Tooltip";

/** A lane's link: the bank's page in a new tab, an app route, or nothing. */
export function RulerLaneLink({ lane, className, style, hint, onEnter, onLeave, children }: {
  lane: UpcomingTimelineLaneDto;
  className: string;
  style: CSSProperties;
  /** Its tooltip. */
  hint: string;
  onEnter: () => void;
  onLeave: () => void;
  children: ReactNode;
}) {
  const common = { className, style, onMouseEnter: onEnter, onMouseLeave: onLeave, onFocus: onEnter, onBlur: onLeave };
  if (lane.route_path == null) {
    return (
      <Tooltip content={hint}>
        <span {...common}>{children}</span>
      </Tooltip>
    );
  }
  if (lane.external) {
    return (
      <Tooltip content={hint}>
        <a {...common} href={lane.route_path} target="_blank" rel="noopener noreferrer">
          {children}
        </a>
      </Tooltip>
    );
  }
  return (
    <Tooltip content={hint}>
      <Link {...common} to={lane.route_path}>
        {children}
      </Link>
    </Tooltip>
  );
}
