import { Fragment, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { CcGlanceCupoBar } from "../charts/lazyCharts";
import type { CcGlanceCupoBarSegment } from "../charts/CcGlanceCupoBar";
import { useTranslation } from "../../i18n";
import { currencyFormatInfo, formatGroupedDecimal, formatMoney } from "../../format";
import { formatMonthShortLabel, formatYearMonthLabel } from "../../formatDateLabel";
import type {
  AccountDetailBundleResponse,
  CcGlanceAmountDto,
  CcGlanceDto,
  CcGlanceSegmentDto,
  CcGlanceSideDto,
} from "../../types";
import { FacturadoIncompleteMark } from "./FacturadoIncompleteMark";
import { Tooltip } from "../ui/Tooltip";
import { queryKeys } from "../../queries/keys";
import styles from "./CreditCardGlance.module.css";
import { MARK_FILL, seriesColor, useChartTheme } from "../../chartTheme";

/** Percent of the bar for a server share (layout only). */
const pct = (share: number): string => `${share * 100}%`;

/** A count of days as copy: «hoy», «en N días», «hace N días». */
function useDaysLabel(): (days: number) => string {
  const { t } = useTranslation();
  return (days) => {
    if (days === 0) return t("accountDetail.creditCard.glance.today");
    if (days === 1) return t("accountDetail.creditCard.glance.inOneDay");
    if (days > 1) return t("accountDetail.creditCard.glance.inDays", { n: days });
    if (days === -1) return t("accountDetail.creditCard.glance.oneDayAgo");
    return t("accountDetail.creditCard.glance.daysAgo", { n: -days });
  };
}

/** Amounts in their own currencies joined by « + », the billing currency plain and the others in the accent colour. */
function AmountsJoined({ amounts, billing }: { amounts: readonly CcGlanceAmountDto[]; billing: string }) {
  return (
    <>
      {amounts.map((a, i) => (
        <Fragment key={a.currency}>
          {i > 0 ? " + " : null}
          <span className={a.currency === billing ? undefined : styles.otherStream}>
            {formatMoney({ value: a.amount, currency: a.currency })}
          </span>
        </Fragment>
      ))}
    </>
  );
}

/** A bar label's amount: the currency's digits without its symbol. */
function bareAmount(amount: number, currency: string): string {
  return formatGroupedDecimal(amount, currencyFormatInfo(currency).minorDigits);
}

type SegmentLook = { background: string; color: string; name: string; kindName: string };

/** The narrowest a segment is drawn, in px (a 2px gap included), so a small month stays visible. */
const MIN_SEGMENT_PX = 4;

/**
 * The bar's segment widths with every segment at least `minPx` wide (layout only: amounts and
 * tooltips keep the server's figures). What the small ones gain comes out of the free part first,
 * then evenly out of what the larger segments have above the minimum.
 */
function widenSmallSegments(shares: readonly number[], widthPx: number, minPx: number): number[] {
  if (!(widthPx > 0)) return [...shares];
  const min = minPx / widthPx;
  const used = shares.reduce((a, b) => a + b, 0);
  const out = shares.map((s) => (s > 0 ? Math.max(s, min) : 0));
  const extra = out.reduce((a, b) => a + b, 0) - used - Math.max(0, 1 - used);
  if (extra <= 0) return out;
  const room = out.reduce((a, s) => (s > min ? a + (s - min) : a), 0);
  if (room <= 0) return out;
  const k = Math.min(1, extra / room);
  return out.map((s) => (s > min ? s - (s - min) * k : s));
}

/** The bracket's span on the widened bar: the same segments it covers on the server's shares. */
function bracketOnWidened(
  bracket: { start_share: number; share: number },
  shares: readonly number[],
  widened: readonly number[]
): { start: number; width: number } {
  const eps = 1e-9;
  let cum = 0;
  let start = 0;
  let width = 0;
  shares.forEach((s, i) => {
    const mid = cum + s / 2;
    if (mid > bracket.start_share - eps && mid < bracket.start_share + bracket.share + eps) width += widened[i]!;
    else if (mid <= bracket.start_share) start += widened[i]!;
    cum += s;
  });
  return { start, width };
}

/**
 * How each segment of a side's bar looks, the same for every side (docs/history/card-statement-streams-plan.md
 * §B: every stream's side is built by one rule): the previous facturación muted, the purchases in the
 * accent, each later cuota month fading a step further into the track.
 */
function segmentLooks(
  segments: readonly CcGlanceSegmentDto[],
  openBillingMonth: string,
  t: (key: string) => string
): SegmentLook[] {
  let cuotaIndex = 0;
  return segments.map((s) => {
    if (s.kind === "previous") {
      return {
        background: MARK_FILL.muted,
        color: "var(--text)",
        name: formatMonthShortLabel(s.billing_month),
        kindName: t("accountDetail.creditCard.glance.segmentPrevious"),
      };
    }
    if (s.kind === "purchases") {
      return {
        background: "var(--series-primary, var(--accent))",
        color: "var(--series-primary, var(--accent))",
        name:
          // The next cycle's purchases (on a close day) are named by their month.
          s.billing_month === openBillingMonth
            ? t("accountDetail.creditCard.glance.purchases")
            : formatMonthShortLabel(s.billing_month),
        kindName: t("accountDetail.creditCard.glance.purchases"),
      };
    }
    // Each later month fades a step further into the track, down to a floor.
    const strength = Math.max(32, 100 - 9 * cuotaIndex++);
    return {
      background: seriesColor("billed", `color-mix(in srgb, var(--cuota-billed) ${strength}%, var(--surface2))`),
      color: "var(--cuota-billed)",
      name: formatMonthShortLabel(s.billing_month),
      kindName: t("accountDetail.creditCard.glance.segmentCuotas"),
    };
  });
}

/**
 * The billing currency's bar: to scale over the cupo, its segments left to right, the bracket over the
 * open facturación, and one row of labels under it — a label only while it fits inside its own
 * segment, stopping at the first that does not (measured: the one computation this block makes).
 */
function SegmentedBar({
  side,
  openBillingMonth,
  figure,
}: {
  side: CcGlanceSideDto;
  /** The open facturación (`glance.open.billing_month`): its purchases read «compras», a later cycle's its month. */
  openBillingMonth: string;
  figure: ReactNode;
  /** How many text lines the labels row took (2 with a segment label, 1 with only the free amount, 0 empty). */
}) {
  const { t } = useTranslation();
  const segments = side.segments ?? [];
  const looks = segmentLooks(segments, openBillingMonth, t);
  const labels = segments.map((s, i) => ({ name: looks[i]!.name, amount: bareAmount(s.amount, side.currency) }));
  // What the fit check reads: the labels' text and the segments' widths.
  const fitKey = segments.map((s, i) => `${labels[i]!.name}|${labels[i]!.amount}|${s.share}`).join(" ");
  const serverShares = segments.map((s) => s.share);
  const [barPx, setBarPx] = useState(0);
  const shares = widenSmallSegments(serverShares, barPx, MIN_SEGMENT_PX);
  // The chart's segments with their tooltips (month, what the segment is, its amount); what the side uses in one piece when
  // the server gives it none (its parts do not add up).
  const barSegments: CcGlanceCupoBarSegment[] = side.segments == null ? [wholeUsedSegment(side, t)] : segments.map((s, i) => ({
    key: `${s.kind}-${s.billing_month}`,
    share: shares[i]!,
    fill: looks[i]!.background,
    title: formatYearMonthLabel(s.billing_month),
    name: looks[i]!.kindName,
    value: formatMoney({ value: s.amount, currency: side.currency }),
  }));

  const barRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);
  const [fitting, setFitting] = useState(0);
  // A theme switch changes the labels' font and the bar's box: measured again in its own commit.
  const theme = useChartTheme();
  useLayoutEffect(() => {
    const bar = barRef.current;
    const measure = measureRef.current;
    if (!bar || !measure) return;
    const fit = () => {
      const width = bar.getBoundingClientRect().width;
      setBarPx(width);
      const drawn = widenSmallSegments(serverShares, width, MIN_SEGMENT_PX);
      const widths = [...measure.children].map((el) => el.getBoundingClientRect().width);
      let n = 0;
      while (n < drawn.length && widths[n]! <= drawn[n]! * width) n++;
      setFitting(n);
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(bar);
    return () => ro.disconnect();
  }, [fitKey, theme]); // eslint-disable-line react-hooks/exhaustive-deps -- `fitKey` carries `serverShares`

  const bracket = side.bracket;
  const bracketSpan = bracket ? bracketOnWidened(bracket, serverShares, shares) : null;
  return (
    <>
      <div className={styles.bracket}>
        {bracket ? (
          <>
            <i style={{ left: pct(bracketSpan!.start), width: pct(bracketSpan!.width) }} />
            {bracket.amount != null ? (
              <span className="mono" style={{ left: pct(bracketSpan!.start + bracketSpan!.width / 2) }}>
                {formatMoney({ value: bracket.amount, currency: side.currency })}
              </span>
            ) : null}
          </>
        ) : null}
      </div>
      {/* The track (the free part) with the Recharts bar over it at full width, no margin: the
          bracket above and the labels below use the same shares over the same width. */}
      <div className={styles.bar} ref={barRef}>
        <CcGlanceCupoBar segments={barSegments} gapPx={2} />
      </div>
      <div className={styles.labels}>
        {segments.slice(0, fitting).map((s, i) => (
          <span key={`${s.kind}-${s.billing_month}`} style={{ width: pct(shares[i]!) }}>
            <em>{labels[i]!.name}</em>
            <b className="mono" style={{ color: looks[i]!.color }}>
              {labels[i]!.amount}
            </b>
          </span>
        ))}
        <span className={styles.spacer} />
        {side.free != null ? <span className={`${styles.free} mono`}>{bareAmount(side.free, side.currency)}</span> : null}
      </div>
      {/* After the labels in the markup so a one-column layout reads bar, labels, figure; on two
          columns it is pinned beside the bar. */}
      <div className={`${styles.figure} mono`} style={{ gridRow: 2 }}>
        {figure}
      </div>
      {/* Hidden copies of every label at their natural width, for the fit check. */}
      <div className={styles.measure} ref={measureRef} aria-hidden>
        {labels.map((l, i) => (
          <span key={i}>
            <em>{l.name}</em>
            <b className="mono">{l.amount}</b>
          </span>
        ))}
      </div>
    </>
  );
}

/** What a side uses, in one piece. */
function wholeUsedSegment(side: CcGlanceSideDto, t: TFunction): CcGlanceCupoBarSegment {
  return {
    key: side.currency,
    share: side.used_share,
    fill: "var(--progress-fill, var(--accent))",
    title: t("accountDetail.creditCard.glance.cupoUsed"),
    name: side.currency.toUpperCase(),
    value: formatMoney({ value: side.used, currency: side.currency }),
    subValue: side.total != null ? `${t("accountDetail.creditCard.glance.of")} ${formatMoney({ value: side.total, currency: side.currency })}` : undefined,
  };
}

/**
 * Another currency's thin bar: its segments when the server gives the side some (the main bar's looks
 * and tooltips), else what it uses in one piece, with its tooltip.
 */
function ThinBar({ side, openBillingMonth }: { side: CcGlanceSideDto; openBillingMonth: string }) {
  const { t } = useTranslation();
  // Built at render (formatted figures follow the language and separator); the bar is static.
  const segments = ((): CcGlanceCupoBarSegment[] => {
    if (side.segments != null) {
      const looks = segmentLooks(side.segments, openBillingMonth, t);
      return side.segments.map((s, i) => {
          const look = looks[i]!;
          return {
            key: `${s.kind}-${s.billing_month}`,
            share: s.share,
            fill: look.background,
            title: formatYearMonthLabel(s.billing_month),
            name: look.kindName,
            value: formatMoney({ value: s.amount, currency: side.currency }),
          };
        });
    }
    return [wholeUsedSegment(side, t)];
  })();
  return <CcGlanceCupoBar segments={segments} gapPx={side.segments != null ? 2 : undefined} />;
}

/** «<used> de <total>», the used figure emphasised. */
function UsedOfTotal({ side, accent }: { side: CcGlanceSideDto; accent: boolean }) {
  const { t } = useTranslation();
  return (
    <>
      <b className={accent ? styles.otherStream : undefined}>{formatMoney({ value: side.used, currency: side.currency })}</b>
      {side.total != null ? (
        <>
          {" "}
          {t("accountDetail.creditCard.glance.of")} {formatMoney({ value: side.total, currency: side.currency })}
        </>
      ) : null}
    </>
  );
}

const BLANK = "\u00a0";

type LabelLines = 0 | 1 | 2;

/**
 * Which rows a card's block has, read from a glance the session holds so the pending block has the
 * loaded one's height: no amounts, only the sides' currencies (billing first; a second side adds the
 * split line, a thin bar and the sum) and the labels row's line count. The previous facturación's
 * line needs no guess: the foot is two lines tall whatever it says (CSS).
 */
type GlanceShape = {
  currencies: string[];
  label_lines: LabelLines;
};

/** The guess for a card with no glance held this session: two currencies. */
const GUESSED_SHAPE: Omit<GlanceShape, "currencies"> & { sides: number } = { sides: 2, label_lines: 2 };

function shapeOf(glance: CcGlanceDto, labelLines: LabelLines): GlanceShape {
  return {
    currencies: glance.sides.map((s) => s.currency),
    label_lines: labelLines,
  };
}

/**
 * The pending block's shape: a glance react-query still holds for this card (another unit's bundle,
 * this session), else the guess.
 */
function usePendingShape(accountId: number): { sides: number; label_lines: LabelLines } {
  const queryClient = useQueryClient();
  const held = queryClient
    .getQueriesData<AccountDetailBundleResponse>({ queryKey: queryKeys.accountDetailAll(String(accountId)) })
    .map(([, data]) => data?.ccLedger?.glance)
    .find((g): g is CcGlanceDto => g != null);
  if (held) {
    const shape = shapeOf(held, GUESSED_SHAPE.label_lines);
    return { sides: shape.currencies.length, label_lines: shape.label_lines };
  }
  return GUESSED_SHAPE;
}

/**
 * The block while the page data is pending (the page dims it): the loaded block's rows with blank
 * text, in the shape of a held glance or the guess (`usePendingShape`), so nothing moves when the data lands. The
 * figure column has a fixed minimum width (CSS), so blank figures keep it.
 */
function PendingGlance({ accountId }: { accountId: number }) {
  const shape = usePendingShape(accountId);
  const multi = shape.sides > 1;
  return (
    <div className={styles.glance}>
      <div className={styles.facturacion}>
        <div className={styles.bill}>
          <div className={styles.month}>{BLANK}</div>
          <div className={`${styles.big} mono`}>{BLANK}</div>
          {multi ? <div className={`${styles.split} mono`}>{BLANK}</div> : null}
          <div className={styles.quiet}>{BLANK}</div>
        </div>
        <div className={styles.foot}>{BLANK}</div>
      </div>
      <div className={styles.cupo}>
        <div className={styles.bracket} />
        <div className={styles.bar} />
        <div className={styles.labels}>
          {shape.label_lines === 2 ? (
            <span>
              <em>{BLANK}</em>
              <b className="mono">{BLANK}</b>
            </span>
          ) : shape.label_lines === 1 ? (
            <span className={`${styles.free} mono`}>{BLANK}</span>
          ) : null}
        </div>
        <div className={`${styles.figure} mono`} style={{ gridRow: 2 }}>
          {BLANK}
        </div>
        {Array.from({ length: shape.sides - 1 }, (_, i) => (
          <Fragment key={i}>
            <div className={styles.thinBar} />
            <div className={`${styles.figure} ${styles.thinFigure} mono`}>{BLANK}</div>
          </Fragment>
        ))}
        {multi ? <div className={`${styles.sum} mono`}>{BLANK}</div> : null}
      </div>
    </div>
  );
}

/**
 * The credit-card page's «at a glance» block (server `glance`, `ccGlance.ts`): the open facturación and
 * the previous one on the left, the cupo per currency on the right. `glance` undefined while the page
 * data is not in (an empty frame, dimmed by the page); null when the card has no open facturación.
 */
export function CreditCardGlance({ accountId, glance }: { accountId: number; glance: CcGlanceDto | null | undefined }) {
  const { t } = useTranslation();
  const daysLabel = useDaysLabel();
  if (glance === null) return null;
  if (glance === undefined) return <PendingGlance accountId={accountId} />;
  const billing = glance.billing_currency;
  const multi = glance.sides.length > 1;
  const [main, ...others] = glance.sides;
  const prev = glance.previous;
  return (
    <div className={styles.glance}>
      <div className={styles.facturacion}>
        <div className={styles.bill}>
          <div className={styles.month}>{formatYearMonthLabel(glance.open.billing_month)}</div>
          <div className={`${styles.big} mono`}>{formatMoney({ value: glance.open.total, currency: billing })}</div>
          {multi ? (
            <div className={`${styles.split} mono`}>
              <AmountsJoined amounts={glance.open.amounts} billing={billing} />
            </div>
          ) : null}
          <div className={styles.quiet}>
            {t("accountDetail.creditCard.glance.closes")} <b className="mono">{glance.open.close_iso}</b> ·{" "}
            {daysLabel(glance.open.days_to_close)}
          </div>
        </div>
        <div className={styles.foot}>
          {prev == null ? null : prev.incomplete && prev.owed.length === 0 ? (
            <>
              {formatMonthShortLabel(prev.billing_month)}{" "}
              {prev.total !== 0 ? <span className="mono">{formatMoney({ value: prev.total, currency: billing })} </span> : null}
              <FacturadoIncompleteMark />
            </>
          ) : prev.paid ? (
            <>
              {formatMonthShortLabel(prev.billing_month)}{" "}
              <span className="mono">{formatMoney({ value: prev.total, currency: billing })}</span>{" "}
              <span className={styles.paid}>{t("accountDetail.creditCard.glance.paid")}</span>
              {prev.is_provisional_close ? (
                <Tooltip content={t("accountDetail.creditCard.provisionalCloseHint")}>
                  <span>*</span>
                </Tooltip>
              ) : null}
            </>
          ) : (
            <>
              <span className={styles.due}>
                {formatMonthShortLabel(prev.billing_month)}{" "}
                <span className="mono">
                  <AmountsJoined amounts={prev.owed} billing={billing} />
                </span>
                {prev.incomplete ? <> <FacturadoIncompleteMark /></> : null}
                {prev.is_provisional_close ? (
                  <Tooltip content={t("accountDetail.creditCard.provisionalCloseHint")}>
                  <span>*</span>
                </Tooltip>
                ) : null}
              </span>
              <br />
              {t("accountDetail.creditCard.glance.payBy")} <b className="mono">{prev.pay_by_iso}</b> ·{" "}
              {daysLabel(prev.days_to_pay_by)}
            </>
          )}
        </div>
      </div>
      <div className={styles.cupo}>
        {main ? <SegmentedBar side={main} openBillingMonth={glance.open.billing_month} figure={<UsedOfTotal side={main} accent={false} />} /> : null}
        {others.map((side) => (
          <Fragment key={side.currency}>
            <div className={styles.thinBar}>
              <ThinBar side={side} openBillingMonth={glance.open.billing_month} />
            </div>
            <div className={`${styles.figure} ${styles.thinFigure} mono`}>
              <UsedOfTotal side={side} accent />
            </div>
          </Fragment>
        ))}
        {glance.total_owed != null ? (
          <div className={`${styles.sum} mono`}>{formatMoney({ value: glance.total_owed, currency: billing })}</div>
        ) : null}
      </div>
    </div>
  );
}
