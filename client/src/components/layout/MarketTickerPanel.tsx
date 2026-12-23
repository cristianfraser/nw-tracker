import { Fragment, memo } from "react";
import { useDisplayPreferences } from "../../context/DisplayPreferencesContext";
import { useTranslation } from "../../i18n";
import { useMarketTickerMarquee } from "../../hooks/useMarketTickerMarquee";
import { AppMarquee, MarqueeSlot } from "./AppMarquee";
import { useMarqueeGroupSize } from "./useMarqueeGroupSize";
import { useTickerStepping } from "./tickerSchedule";
import { DeltaMetricFlow } from "../dashboard/DeltaMetricFlow";
import { cn } from "../../cn";
import { loadableClass } from "../ui/Loadable";
import { OffHoursMarked, type OffHoursPrice } from "../offHours/OffHoursMark";
import styles from "./MarketTickerPanel.module.css";

const MarqueeSegmentSeparator = memo(function MarqueeSegmentSeparator() {
  return <span className={styles.sep} aria-hidden />;
});

/** Memoized: a ticker refetch re-renders only the items whose figures changed, in every copy of the strip. */
const MarqueeItemContent = memo(function MarqueeItemContent({
  label,
  value,
  delta,
  deltaFractionDigits,
  showDelta,
  offHours,
}: {
  offHours?: OffHoursPrice | null;
  label: string;
  value: string;
  delta?: number | null;
  deltaFractionDigits?: number;
  showDelta?: boolean;
}) {
  // Subscribed to the display preferences: the delta and the off-hours tooltip are formatted at
  // render, so a language or separator change must re-render an item whose props did not change.
  useDisplayPreferences();
  return (
    <span className={styles.item}>
      <span className={styles.label}>{label}</span>
      <OffHoursMarked price={offHours ?? null} placement="sup" size={8} markClassName={styles.offHoursMark}>
        <MarqueeSlot className={cn(styles.value, "mono")}>{value}</MarqueeSlot>
      </OffHoursMarked>
      {showDelta ? (
        <MarqueeSlot>
          <DeltaMetricFlow
            delta={delta ?? null}
            animated={false}
            fractionDigits={deltaFractionDigits ?? 2}
            deltaFormat="percent"
            className={styles.delta}
          />
        </MarqueeSlot>
      ) : null}
    </span>
  );
});

type MarqueeItems = ReturnType<typeof useMarketTickerMarquee>["items"];

/** An item with its separator is at most this wide (the widest measured is 208 px). */
const WIDEST_ITEM_PX = 240;

const MarqueeTrack = memo(function MarqueeTrack({ items }: { items: MarqueeItems }) {
  const groupSize = useMarqueeGroupSize(WIDEST_ITEM_PX);
  const groups: { item: MarqueeItems[number]; index: number }[][] = [];
  items.forEach((item, index) => {
    if (index % groupSize === 0) groups.push([]);
    groups.at(-1)?.push({ item, index });
  });
  return (
    <>
      {groups.map((group) => (
        // One marquee cell: a run of items, each with its separator, that moves as one piece.
        <span className={styles.cell} key={group.map(({ item, index }) => `${item.kind}-${item.label}-${index}`).join("|")}>
          {group.map(({ item, index }) => (
            // The index only breaks ties between equal kind and label; the marquee list is never reordered.
            <Fragment key={`${item.kind}-${item.label}-${index}`}>
              <MarqueeItemContent
                label={item.label}
                value={item.value}
                delta={"delta" in item ? item.delta : undefined}
                deltaFractionDigits={"fractionDigits" in item ? item.fractionDigits : 0}
                offHours={item.kind === "equity" ? item.offHours : null}
                showDelta={
                  item.kind === "usd_live" ||
                  item.kind === "fx_pair" ||
                  item.kind === "uno_a" ||
                  item.kind === "risky_norris" ||
                  item.kind === "risky_norris_proxy" ||
                  item.kind === "equity"
                }
              />
              <MarqueeSegmentSeparator />
            </Fragment>
          ))}
        </span>
      ))}
    </>
  );
});

export function MarketTickerPanel() {
  const { t } = useTranslation();
  const { items, loading } = useMarketTickerMarquee();
  const ready = items.length > 0;
  const stepping = useTickerStepping();

  return (
    <aside className="market-ticker-panel" data-track-section="ticker" aria-label={t("marketTicker.panelAria")}>
      <div
        className={loadableClass(loading, styles.marqueeWrap, !ready && styles.marqueeWrapIdle)}
      >
        {ready ? (
          <AppMarquee speed={42} stepping={stepping} className={styles.marquee}>
            <MarqueeTrack items={items} />
          </AppMarquee>
        ) : (
          <span className={cn(styles.loading, "muted")} />
        )}
      </div>
    </aside>
  );
}
