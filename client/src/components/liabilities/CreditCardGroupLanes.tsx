import { Fragment, useCallback, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "../../i18n";
import { formatMoney, formatPct } from "../../format";
import { formatDayMonthShortLabel, formatMonthShortLabel } from "../../formatDateLabel";
import { cn } from "../../cn";
import type {
  CcGlanceAmountDto,
  CcGroupLaneCardDto,
  CcGroupLaneEventDto,
  CcGroupLanesResponse,
} from "../../types";
import styles from "./CreditCardGroupLanes.module.css";
import { laneLabelLayout, type LaneLabelPlacement } from "./laneLabelLayout";

/** Owed per currency (the server's list: the plain currency first, another only when owed), the others in the accent colour after « + ». */
function OwedSplit({ owed, plain }: { owed: readonly CcGlanceAmountDto[]; plain: ReadonlySet<string> }) {
  return (
    <>
      {owed.map((a, i) => (
        <Fragment key={a.currency}>
          {i > 0 ? " + " : null}
          <span className={plain.has(a.currency) ? undefined : styles.foreign}>
            {formatMoney({ value: a.amount, currency: a.currency })}
          </span>
        </Fragment>
      ))}
    </>
  );
}

/**
 * The owed figure: the display unit's value on top. A lane whose card bills in another currency
 * sends that value (`inUnit`), and what the card owes in its own currencies goes under it; a lane
 * already in the unit (and the total row) shows `owedTotal`, with its split per currency under it
 * only when there is more than one.
 */
function OwedCell({
  owedTotal,
  currency,
  owed,
  plain,
  inUnit,
}: {
  owedTotal: number;
  currency: string;
  owed: readonly CcGlanceAmountDto[];
  plain: ReadonlySet<string>;
  inUnit?: { value: number; unit: string } | null;
}) {
  const { t } = useTranslation();
  const converted = inUnit != null;
  return (
    <span className={cn(styles.owed, "mono")}>
      {converted ? (
        <b title={t("groupPage.creditCardLanes.owedInUnitHint")}>{formatMoney({ value: inUnit.value, currency: inUnit.unit })}</b>
      ) : (
        <b>{formatMoney({ value: owedTotal, currency })}</b>
      )}
      {converted || owed.length > 1 ? (
        <span className={styles.split}>
          <OwedSplit owed={owed} plain={plain} />
        </span>
      ) : null}
    </span>
  );
}

function CupoCell({ cupo, currency, withTotal }: { cupo: CcGroupLaneCardDto["cupo"]; currency: string; withTotal: boolean }) {
  const { t } = useTranslation();
  if (cupo == null) return <span className={cn(styles.cupo, "mono")}>—</span>;
  return (
    <span className={cn(styles.cupo, "mono")} title={t("groupPage.creditCardLanes.cupoOf", { total: formatMoney({ value: cupo.total, currency }) })}>
      <span className={styles.cupoLine}>
        <span className={styles.cupoBar} aria-hidden>
          <i style={{ width: `${Math.min(1, cupo.used_share) * 100}%` }} />
        </span>
        <span className={styles.cupoPct}>{formatPct(cupo.used_share * 100, 0)}</span>
      </span>
      {withTotal ? (
        <span className={styles.sub}>
          {t("groupPage.creditCardLanes.cupoOf", { total: formatMoney({ value: cupo.total, currency }) })}
        </span>
      ) : null}
    </span>
  );
}

const BLANK = "\u00a0";

const ALIGN_CLASS = { center: undefined, start: styles.alignStart, end: styles.alignEnd } as const;

/** A tick label near an end of the axis ends (or, the first, starts) at its day, inside the lane. */
function tickClass(share: number): string | undefined {
  return share > 0.92 ? styles.tickEnd : undefined;
}

function samePlacements(a: readonly LaneLabelPlacement[] | null, b: readonly LaneLabelPlacement[]): boolean {
  return a != null && a.length === b.length && a.every((p, i) => p.align === b[i]!.align && p.tier === b[i]!.tier);
}

/**
 * A card's lane: the shared date axis with today marked and each event on its day — a close
 * (ring) and the pay-bys (filled), kind over the dot, amount under it. The labels are placed in
 * pixels (`laneLabelLayout`, from the lane's width and each label's measured width, again when the
 * lane resizes): centred, or turned to one side to stay inside the lane and clear of a near
 * neighbour, so every amount stays on one line; only an event with no side clear drops to a second
 * tier. The lane reports whether it needs that tier (`onTwoTiers`), and the list makes every lane
 * that tall (`twoTiers`) so its rows stay one height (layout only).
 */
function Lane({
  card,
  axis,
  twoTiers,
  onTwoTiers,
}: {
  card: CcGroupLaneCardDto;
  axis: CcGroupLanesResponse["axis"];
  twoTiers: boolean;
  onTwoTiers: (accountId: number, needs: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const color = `rgb(${card.color_rgb})`;
  const laneRef = useRef<HTMLDivElement>(null);
  // Null until measured: the first render centres every label, and the layout effect places them
  // before the browser paints.
  const [placements, setPlacements] = useState<LaneLabelPlacement[] | null>(null);
  // The events by value: a refetch hands over equal events in a new array, which must not
  // re-measure the lane or re-create its observer.
  const eventsKey = card.events
    .map((e) => [e.kind, e.billing_month, e.share, e.amount, e.estimate ? 1 : 0, e.days < 0 ? 1 : 0].join("|"))
    .join(";");
  useLayoutEffect(() => {
    const lane = laneRef.current;
    if (!lane) return;
    const measure = () => {
      const laneWidth = lane.clientWidth;
      const events = [...lane.querySelectorAll<HTMLElement>("[data-lane-event]")];
      const widths = events.map((ev) =>
        Math.max(...[...ev.querySelectorAll<HTMLElement>("em, b")].map((label) => label.offsetWidth))
      );
      const next = laneLabelLayout(
        events.map((ev) => Number(ev.dataset.share) * laneWidth),
        widths,
        laneWidth
      );
      setPlacements((prev) => (samePlacements(prev, next) ? prev : next));
    };
    measure();
    // Label widths change once the web fonts arrive; the lane's own size may not.
    let live = true;
    void document.fonts?.ready.then(() => {
      if (live) measure();
    });
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    ro?.observe(lane);
    return () => {
      live = false;
      ro?.disconnect();
    };
  }, [eventsKey, card.billing_currency, i18n.language]);
  const needsTwoTiers = placements?.some((p) => p.tier === 1) ?? false;
  const accountId = card.account_id;
  useLayoutEffect(() => {
    onTwoTiers(accountId, needsTwoTiers);
    return () => onTwoTiers(accountId, false);
  }, [accountId, needsTwoTiers, onTwoTiers]);
  const kindLabel = (e: CcGroupLaneEventDto) =>
    e.kind === "close"
      ? t("accountDetail.creditCard.glance.closes")
      : e.days < 0
        ? t("groupPage.creditCardLanes.overdue")
        : t("accountDetail.creditCard.glance.payBy");
  return (
    <div ref={laneRef} className={cn(styles.lane, twoTiers && styles.laneTwoTiers)}>
      <div className={styles.rail} />
      <div className={styles.today} style={{ left: `${axis.today_share * 100}%` }} />
      {card.events.map((e, i) => {
        const placed = placements?.[i];
        const tier1 = placed?.tier === 1;
        const amount = (
          <b className="mono">
            {e.estimate ? "≈" : ""}
            {formatMoney({ value: e.amount, currency: card.billing_currency })}
          </b>
        );
        return (
          <span
            key={`${e.kind}-${e.billing_month}`}
            data-lane-event
            data-share={e.share}
            className={cn(
              styles.event,
              placed && ALIGN_CLASS[placed.align],
              tier1 && styles.tier1,
              e.kind === "pay_by" && e.days < 0 && styles.overdue
            )}
            style={{ left: `${e.share * 100}%`, "--lane-color": color } as CSSProperties}
            title={`${e.iso} · ${formatMonthShortLabel(e.billing_month)}${e.estimate ? ` · ${t("groupPage.creditCardLanes.estimateHint")}` : ""}`}
          >
            {/* First tier: kind over the dot, amount under it; second tier: the dot, then amount and
                kind under the first tier's amount line. */}
            {tier1 ? null : <em>{kindLabel(e)}</em>}
            <i className={e.kind === "close" ? styles.ring : styles.dot} aria-hidden />
            {amount}
            {tier1 ? <em>{kindLabel(e)}</em> : null}
          </span>
        );
      })}
      <div className={styles.laneTicks} aria-hidden>
        {axis.ticks.map((tk) => (
          <span key={tk.iso} className={tickClass(tk.share)} style={{ left: `${tk.share * 100}%` }}>
            {formatDayMonthShortLabel(tk.iso)}
          </span>
        ))}
      </div>
    </div>
  );
}

/**
 * A card's row in the nav frame: its name, swatch and link as the loaded row draws them; the sub
 * line, the owed and cupo figures and the lane's events blank, each in the element the loaded row
 * puts there, so the row is the loaded row's height at every width (on a phone, a card owing in
 * one currency in the display unit draws its owed figure on one line, 17px shorter).
 */
function FramedRow({ card }: { card: CcGroupLaneCardDto }) {
  return (
    <div className={styles.row} role="row">
      <span className={styles.name} role="rowheader">
        <Link to={`/account/${card.account_id}`} className={styles.cardLink}>
          <i className={styles.swatch} style={{ background: `rgb(${card.color_rgb})` }} aria-hidden />
          {card.name}
        </Link>
        <span className={styles.sub}>{BLANK}</span>
      </span>
      {/* The owed figure keeps its second line (the card's own currencies under the unit's value,
          or its two sides): on a phone the cupo sits under it, so that line sets the row's height. */}
      <span className={cn(styles.owed, "mono")}>
        <b>{BLANK}</b>
        <span className={styles.split}>{BLANK}</span>
      </span>
      <span className={cn(styles.cupo, "mono")}>
        <span className={styles.cupoLine}>{BLANK}</span>
      </span>
      <span className={styles.laneCol}>
        <div className={styles.lane}>
          <div className={styles.rail} />
          <div className={styles.laneTicks} aria-hidden />
        </div>
      </span>
    </div>
  );
}

/**
 * The credit-card group page's head (server `ccGroupLanes.ts`): a total row, then one lane per
 * card — owed, its cupo, its close and pay-bys on a date axis shared by every card. The markup is
 * in that order, which is the drawn order at every width. Every figure is
 * the server's (each card's glance); the client only places them. A lane formats in its card's
 * `billing_currency`, with its value in the display unit under the owed figure when the server
 * sends it; the total row formats in the payload's `unit`. One rendering at every width: a
 * container query moves the lane under the card on a narrow tile.
 *
 * `framed`: `data` is the nav tree's frame (`emptyCcGroupLanes` with the group's node), drawn while
 * the first payload loads — each card's name, colour and link, every figure blank at the loaded
 * row's height (the sub line, the owed and cupo lines, the lane's two tiers), so the rows fill in
 * where they stand when the payload lands.
 */
export function CreditCardGroupLanes({
  data,
  loading,
  framed = false,
}: {
  data: CcGroupLanesResponse;
  loading?: boolean;
  framed?: boolean;
}) {
  const { t } = useTranslation();
  const unit = data.unit;
  // The cards whose lane needs a second tier: while any does, every lane is that tall.
  const [twoTierCards, setTwoTierCards] = useState<ReadonlySet<number>>(() => new Set());
  const onTwoTiers = useCallback((accountId: number, needs: boolean) => {
    setTwoTierCards((prev) => {
      if (prev.has(accountId) === needs) return prev;
      const next = new Set(prev);
      if (needs) next.add(accountId);
      else next.delete(accountId);
      return next;
    });
  }, []);
  const twoTiers = twoTierCards.size > 0;
  const n = data.cards.length;
  const frames = new Set(data.cards.map((c) => c.billing_currency));
  if (n === 0 && !loading) return <p className="muted">{t("groupPage.creditCardLanes.noCards")}</p>;
  return (
    <div className={styles.frame}>
      <div className={styles.lanes} role="table" aria-busy={loading || undefined}>
        <div className={cn(styles.row, styles.head)} role="row">
          <span className={styles.name} role="columnheader">
            {t("groupPage.creditCardLanes.colCard")}
          </span>
          <span className={styles.owedHead} role="columnheader">
            {t("groupPage.creditCardLanes.colOwed")}
          </span>
          <span className={styles.cupoHead} role="columnheader">
            {t("groupPage.creditCardLanes.colCupo")}
          </span>
          <span className={styles.laneCol} aria-hidden>
            <span className={styles.headTicks}>
              {data.axis.ticks.map((tk) => (
                <span key={tk.iso} className={tickClass(tk.share)} style={{ left: `${tk.share * 100}%` }}>
                  {formatDayMonthShortLabel(tk.iso)}
                </span>
              ))}
            </span>
          </span>
        </div>

        <div className={cn(styles.row, styles.totalRow)} role="row">
          <span className={styles.name} role="rowheader">
            {/* The placeholder frame (no cards yet) keeps the row's height with blank text. */}
            {n === 0 ? BLANK : n === 1 ? t("groupPage.creditCardLanes.totalOne") : t("groupPage.creditCardLanes.total", { n })}
          </span>
          {/* Blank, the total's owed keeps its per-currency line (a card owing in two currencies). */}
          {n === 0 || framed ? (
            <span className={styles.owed}>
              <b>{BLANK}</b>
              <span className={styles.split}>{BLANK}</span>
            </span>
          ) : (
            <OwedCell owedTotal={data.total.owed_total} currency={unit} owed={data.total.owed} plain={frames} />
          )}
          {/* Blank, the total's cupo is two lines (the bar, «of $X»). */}
          {n === 0 || framed ? (
            <span className={styles.cupo}>
              {BLANK}
              <span className={styles.sub}>{BLANK}</span>
            </span>
          ) : (
            <CupoCell cupo={data.total.cupo} currency={unit} withTotal />
          )}
        </div>

        {framed
          ? data.cards.map((card) => <FramedRow key={card.account_id} card={card} />)
          : data.cards.map((card) => (
              <div key={card.account_id} className={styles.row} role="row">
                <span className={styles.name} role="rowheader">
                  <Link to={`/account/${card.account_id}`} className={styles.cardLink}>
                    <i className={styles.swatch} style={{ background: `rgb(${card.color_rgb})` }} aria-hidden />
                    {card.name}
                  </Link>
                  <span className={styles.sub}>
                    {card.previous == null ? null : card.previous.paid ? (
                      <span className={styles.paid}>
                        ✓ {t("groupPage.creditCardLanes.paidMonth", { month: formatMonthShortLabel(card.previous.billing_month) })}
                      </span>
                    ) : (
                      t("groupPage.creditCardLanes.billedToPay", { month: formatMonthShortLabel(card.previous.billing_month) })
                    )}
                  </span>
                </span>
                <OwedCell
                  owedTotal={card.owed_total}
                  currency={card.billing_currency}
                  owed={card.owed}
                  plain={new Set([card.billing_currency])}
                  inUnit={card.owed_in_unit == null ? null : { value: card.owed_in_unit, unit }}
                />
                <CupoCell cupo={card.cupo} currency={card.billing_currency} withTotal={false} />
                <span className={styles.laneCol}>
                  <Lane card={card} axis={data.axis} twoTiers={twoTiers} onTwoTiers={onTwoTiers} />
                </span>
              </div>
            ))}
      </div>
    </div>
  );
}
