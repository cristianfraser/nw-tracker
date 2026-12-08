import { Fragment } from "react";
import { useTranslation } from "../../i18n";
import { useMarketTickerMarquee } from "../../hooks/useMarketTickerMarquee";
import { AppMarquee } from "./AppMarquee";
import { DeltaMetricFlow } from "../dashboard/DeltaMetricFlow";
import { cn } from "../../cn";
import { loadableClass } from "../ui/Loadable";
import { OffHoursMarked, type OffHoursPrice } from "../offHours/OffHoursMark";
import styles from "./MarketTickerPanel.module.css";

function MarqueeSegmentSeparator() {
  return <span className={styles.sep} aria-hidden />;
}

function MarqueeItemContent({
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
  return (
    <span className={styles.item}>
      <span className={styles.label}>{label}</span>
      <OffHoursMarked price={offHours ?? null} placement="sup" size={8} markClassName={styles.offHoursMark}>
        <span className={cn(styles.value, "mono")}>{value}</span>
      </OffHoursMarked>
      {showDelta ? (
        <DeltaMetricFlow
          delta={delta ?? null}
          animated={false}
          fractionDigits={deltaFractionDigits ?? 2}
          deltaFormat="percent"
          className={styles.delta}
        />
      ) : null}
    </span>
  );
}

function MarqueeTrack({ items }: { items: ReturnType<typeof useMarketTickerMarquee>["items"] }) {
  return (
    <>
      {items.map((item, i) => (
        // The index only breaks ties between equal kind and label; the marquee list is never reordered.
        // react-doctor-disable-next-line react-doctor/no-array-index-as-key
        <Fragment key={`${item.kind}-${item.label}-${i}`}>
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
    </>
  );
}

export function MarketTickerPanel() {
  const { t } = useTranslation();
  const { items, loading } = useMarketTickerMarquee();
  const ready = items.length > 0;

  return (
    <aside className="market-ticker-panel" aria-label={t("marketTicker.panelAria")}>
      <div
        className={loadableClass(loading, styles.marqueeWrap, !ready && styles.marqueeWrapIdle)}
      >
        {ready ? (
          <AppMarquee speed={42} play>
            <MarqueeTrack items={items} />
          </AppMarquee>
        ) : (
          <span className={cn(styles.loading, "muted")} />
        )}
      </div>
    </aside>
  );
}
