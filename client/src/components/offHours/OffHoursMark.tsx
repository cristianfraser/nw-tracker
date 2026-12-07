import type { OffHoursSession } from "../../types";
import { useTranslation } from "../../i18n";
import { formatNewYorkTradeTime } from "../../formatDateLabel";
import { MoonIcon } from "../icons/MoonIcon";
import { MoonriseIcon } from "../icons/MoonriseIcon";
import { SunriseIcon } from "../icons/SunriseIcon";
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

const ICONS = { pre: SunriseIcon, post: MoonriseIcon, overnight: MoonIcon } as const;

/** The session's icon (sunrise, moonrise, moon) with a tooltip naming the session and the trade's New York time. */
export function OffHoursMark({ price, size = 12 }: { price: OffHoursPrice; size?: number }) {
  const { t } = useTranslation();
  const session = t(`app.offHours.sessions.${price.session}`);
  const label = price.tradedAt != null ? t("app.offHours.tooltip", { session, time: formatNewYorkTradeTime(price.tradedAt) }) : session;
  const Icon = ICONS[price.session];
  return (
    <span className={styles.mark} title={label} role="img" aria-label={label}>
      <Icon size={size} />
    </span>
  );
}
