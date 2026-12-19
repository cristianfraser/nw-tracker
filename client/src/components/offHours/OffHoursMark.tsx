import type { ReactNode } from "react";
import { Tooltip } from "../ui/Tooltip";
import type { OffHoursSession } from "../../types";
import { cn } from "../../cn";
import { useTranslation } from "../../i18n";
import { formatNewYorkTradeTime } from "../../formatDateLabel";
import { MoonIcon } from "../icons/MoonIcon";
import { SunriseIcon } from "../icons/SunriseIcon";
import { SunsetIcon } from "../icons/SunsetIcon";
import styles from "./OffHoursMark.module.css";

/** A figure priced by an off-hours trade: its session and the trade's time (ISO). */
export type OffHoursPrice = { session: OffHoursSession; tradedAt: string | null };

/** The flags of a dashboard row, a watchlist row or a chip, as the mark reads them; null for an official price. */
export function offHoursPriceOf(flags: { price_session?: OffHoursSession; price_traded_at?: string } | null | undefined): OffHoursPrice | null {
  return flags?.price_session != null ? { session: flags.price_session, tradedAt: flags.price_traded_at ?? null } : null;
}

/** The flags of a nav card value (any subtree row priced off-hours: the latest trade's session). */
export function offHoursPriceOfNavValue(v: { off_hours: boolean; off_hours_session: OffHoursSession | null; off_hours_traded_at: string | null } | null | undefined): OffHoursPrice | null {
  return v?.off_hours && v.off_hours_session != null ? { session: v.off_hours_session, tradedAt: v.off_hours_traded_at } : null;
}

const ICONS = { pre: SunriseIcon, post: SunsetIcon, overnight: MoonIcon } as const;

/** The words for an off-hours price: its session and the trade's New York time («Post-market · 18:41 NY»). */
export function useOffHoursLabel(): (price: OffHoursPrice) => string {
  const { t } = useTranslation();
  return (price) => {
    const session = t(`app.offHours.sessions.${price.session}`);
    return price.tradedAt != null ? t("app.offHours.tooltip", { session, time: formatNewYorkTradeTime(price.tradedAt) }) : session;
  };
}

/**
 * Where the session icon sits. Beside a figure that lines up with others (a card, a column) it
 * takes no room: it is drawn over the space next to the figure, so the figure sits where it would
 * without it. In running text it is a word of the sentence.
 * - `sup`: a small icon raised after the figure, like a superscript (headline values);
 * - `gutter`: the icon before the figure, in the space to its left (right-aligned columns);
 * - `inline`: the icon in the text's flow, after the figure (a sentence).
 */
export type OffHoursPlacement = "sup" | "gutter" | "inline";

/** The session's icon (sunrise, sunset, moon) with a tooltip naming the session and the trade's New York time. */
function OffHoursIcon({
  price,
  size,
  placement,
  className,
}: {
  price: OffHoursPrice;
  size: number;
  placement: OffHoursPlacement;
  className?: string;
}) {
  const label = useOffHoursLabel()(price);
  const Icon = ICONS[price.session];
  return (
    // The icon may sit inside a link or a card: no tab stop of its own; its name is the label either way.
    <Tooltip content={label} delay={0} focusable={false}>
      <span className={cn(styles.mark, styles[placement], className)} role="img" aria-label={label}>
        <Icon size={size} />
      </span>
    </Tooltip>
  );
}

/**
 * A figure with its off-hours session icon drawn beside it (no icon, and no wrapper, for an
 * official price). The figure keeps its own box: the icon is positioned over the space next to it.
 */
export function OffHoursMarked({
  price,
  placement,
  size = placement === "sup" ? 9 : 12,
  className,
  markClassName,
  children,
}: {
  price: OffHoursPrice | null;
  placement: OffHoursPlacement;
  size?: number;
  className?: string;
  /** Moves the icon where the figure's surroundings need it (the ticker raises it above its line). */
  markClassName?: string;
  children: ReactNode;
}) {
  if (price == null) return <>{children}</>;
  if (placement === "inline") {
    return (
      <>
        {children}
        <OffHoursIcon price={price} size={size} placement={placement} className={markClassName} />
      </>
    );
  }
  return (
    <span className={cn(styles.anchor, className)}>
      {children}
      <OffHoursIcon price={price} size={size} placement={placement} className={markClassName} />
    </span>
  );
}
