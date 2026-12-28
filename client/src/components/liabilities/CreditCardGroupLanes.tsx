import { Fragment, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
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
import { CardOwedUnknownReason } from "../account/AccountHistoryNotice";
import { Tooltip, TooltipIconButton } from "../ui/Tooltip";
import {
  laneDotHitExtents,
  laneEventRank,
  laneLabelLayout,
  type LaneDotHitExtent,
  type LaneLabelPlacement,
} from "./laneLabelLayout";
import { entityCss, useChartTheme } from "../../chartTheme";
import { dataFill } from "../../dataColors";

const BLANK = "\u00a0";

/** Owed per currency (the server's list: the plain currency first, another only when owed), the others in the accent colour after « + ». */
function OwedSplit({ owed, plain }: { owed: readonly CcGlanceAmountDto[]; plain: ReadonlySet<string> }) {
  return (
    <>
      {owed.map((a, i) => (
        <Fragment key={a.currency}>
          {i > 0 ? " + " : null}
          <span className={plain.has(a.currency) ? undefined : styles.otherStream}>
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
 * only when there is more than one. The second line is always there (blank when it has nothing to
 * say), so every row is one height whatever its card owes, and the nav's frame is that height too.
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
        <Tooltip content={t("groupPage.creditCardLanes.owedInUnitHint")}>
          <b>{formatMoney({ value: inUnit.value, currency: inUnit.unit })}</b>
        </Tooltip>
      ) : (
        <b>{formatMoney({ value: owedTotal, currency })}</b>
      )}
      <span className={styles.split}>{converted || owed.length > 1 ? <OwedSplit owed={owed} plain={plain} /> : BLANK}</span>
    </span>
  );
}

function CupoCell({ cupo, currency, withTotal }: { cupo: CcGroupLaneCardDto["cupo"]; currency: string; withTotal: boolean }) {
  const { t } = useTranslation();
  if (cupo == null) return <span className={cn(styles.cupo, "mono")}>—</span>;
  return (
    <Tooltip content={t("groupPage.creditCardLanes.cupoOf", { total: formatMoney({ value: cupo.total, currency }) })}>
      <span className={cn(styles.cupo, "mono")}>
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
    </Tooltip>
  );
}

const ALIGN_CLASS = { center: undefined, start: styles.alignStart, end: styles.alignEnd } as const;

/**
 * A label's side before the lane is measured: toward the lane's middle, so it stays inside the
 * lane whatever its width (a label is far narrower than half a lane). Centred on a day at an end
 * of the axis — the latest pay-by is the axis's end — it stuck out past the page's edge, and the
 * measuring layout that followed made Firefox flash the page scrollbar.
 */
function unmeasuredAlign(share: number): keyof typeof ALIGN_CLASS {
  return share > 0.5 ? "end" : "start";
}

/** A tick label near an end of the axis ends (or, the first, starts) at its day, inside the lane. */
function tickClass(share: number): string | undefined {
  return share > 0.92 ? styles.tickEnd : undefined;
}

type LaneLayout = { placements: LaneLabelPlacement[]; hits: LaneDotHitExtent[] };

function sameLayout(a: LaneLayout | null, b: LaneLayout): boolean {
  return (
    a != null &&
    a.placements.length === b.placements.length &&
    a.placements.every((p, i) => p.align === b.placements[i]!.align && p.hidden === b.placements[i]!.hidden) &&
    a.hits.every((h, i) => h.left === b.hits[i]!.left && h.right === b.hits[i]!.right)
  );
}

/**
 * A card's lane: the shared date axis with today marked and each event on its day — a close
 * (ring) and the pay-bys (filled), kind over the dot, amount under it. The labels are placed in
 * pixels (`laneLabelLayout`, from the lane's width, each label's measured width and its rank, again
 * when the lane resizes): centred, or turned to one side to stay inside the lane and clear of a near
 * neighbour, so every amount stays on one line. The lane is one height: a label with no clear side
 * is hidden (the lower rank gives way: an amount due on a closed bill, then the close, then an open
 * bill's estimate). Every dot is a button whose hover / tap tooltip (`Tooltip`) states the event's
 * kind, date, bill and amount, so a hidden label stays reachable on every device. Only the dots
 * take the pointer (the events' label boxes overlap their neighbours' dots exactly when labels
 * collide): each dot's hit area is the app's tap size, cut at the midpoint to a nearer dot
 * (`laneDotHitExtents`), so the nearer dot wins.
 */
function Lane({ card, axis }: { card: CcGroupLaneCardDto; axis: CcGroupLanesResponse["axis"] }) {
  const { t, i18n } = useTranslation();
  const color = dataFill(entityCss(card.color_rgb));
  const laneRef = useRef<HTMLDivElement>(null);
  // Null until measured: the first render turns each label toward the lane's middle
  // (`unmeasuredAlign`), and the layout effect places them before the browser paints.
  const [layout, setLayout] = useState<LaneLayout | null>(null);
  // The events by value: a refetch hands over equal events in a new array, which must not
  // re-measure the lane or re-create its observer.
  const eventsKey = card.events
    .map((e) => [e.kind, e.billing_month, e.share, e.amount, e.estimate ? 1 : 0, e.days < 0 ? 1 : 0].join("|"))
    .join(";");
  // A theme switch changes the labels' font: measured again in its own commit.
  const theme = useChartTheme();
  useLayoutEffect(() => {
    const lane = laneRef.current;
    if (!lane) return;
    const measure = () => {
      const laneWidth = lane.clientWidth;
      const events = [...lane.querySelectorAll<HTMLElement>("[data-lane-event]")];
      const widths = events.map((ev) =>
        Math.max(...[...ev.querySelectorAll<HTMLElement>("em, b")].map((label) => label.offsetWidth))
      );
      const xs = events.map((ev) => Number(ev.dataset.share) * laneWidth);
      const next: LaneLayout = {
        placements: laneLabelLayout(xs, widths, events.map((ev) => Number(ev.dataset.rank)), laneWidth),
        hits: laneDotHitExtents(xs),
      };
      setLayout((prev) => (sameLayout(prev, next) ? prev : next));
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
  }, [eventsKey, card.billing_currency, i18n.language, theme]);
  const kindLabel = (e: CcGroupLaneEventDto) =>
    e.kind === "close"
      ? t("accountDetail.creditCard.glance.closes")
      : e.days < 0
        ? t("groupPage.creditCardLanes.overdue")
        : t("accountDetail.creditCard.glance.payBy");
  return (
    <div ref={laneRef} className={styles.lane}>
      <div className={styles.rail} />
      <div className={styles.today} style={{ left: `${axis.today_share * 100}%` }} />
      {card.events.map((e, i) => {
        const placed = layout?.placements[i];
        const hit = layout?.hits[i];
        const amount = `${e.estimate ? "≈" : ""}${formatMoney({ value: e.amount, currency: card.billing_currency })}`;
        const label = t("groupPage.creditCardLanes.eventLabel", { kind: kindLabel(e), date: e.iso, amount });
        return (
          <span
            key={`${e.kind}-${e.billing_month}`}
            data-lane-event
            data-share={e.share}
            data-rank={laneEventRank(e)}
            className={cn(
              styles.event,
              ALIGN_CLASS[placed ? placed.align : unmeasuredAlign(e.share)],
              placed?.hidden && styles.labelHidden,
              e.kind === "pay_by" && e.days < 0 && styles.overdue
            )}
            style={
              {
                left: `${e.share * 100}%`,
                "--lane-color": color,
                ...(hit ? { "--hit-left": `${hit.left}px`, "--hit-right": `${hit.right}px` } : {}),
              } as CSSProperties
            }
          >
            {/* The labels are what the dot's button names; a hidden one keeps its width for the layout. */}
            <em aria-hidden>{kindLabel(e)}</em>
            <Tooltip
              content={
              <span className={styles.eventCard}>
                <span>{label}</span>
                <span className={styles.eventCardSub}>
                  {t("groupPage.creditCardLanes.eventBill", { month: formatMonthShortLabel(e.billing_month) })}
                </span>
                {e.estimate ? <span className={styles.eventCardSub}>{t("groupPage.creditCardLanes.estimateHint")}</span> : null}
              </span>
              }
            >
              <TooltipIconButton className={styles.dotButton} aria-label={label}>
                <i className={e.kind === "close" ? styles.ring : styles.dot} aria-hidden />
              </TooltipIconButton>
            </Tooltip>
            <b className="mono" aria-hidden>
              {amount}
            </b>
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
 * puts there, so the row is the loaded row's height at every width (the owed figure is two lines
 * in every row, loaded or framed).
 */
function FramedRow({ card }: { card: CcGroupLaneCardDto }) {
  return (
    <div className={styles.row} role="row">
      <span className={styles.name} role="rowheader">
        <Link to={`/account/${card.account_id}`} className={styles.cardLink}>
          <i className={styles.swatch} style={{ background: dataFill(entityCss(card.color_rgb)) }} aria-hidden />
          {card.name}
        </Link>
        <span className={styles.sub}>{BLANK}</span>
      </span>
      {/* The owed figure's two lines, as every loaded row draws them. */}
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
 * row's height (the sub line, the owed figure's two lines, the cupo line, the lane), so the rows fill in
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
  const n = data.cards.length;
  const frames = new Set(data.cards.map((c) => c.billing_currency));
  const unknown = data.owed_unknown?.map((card) => (
    <p key={card.account_id} className="muted">
      <Link to={`/account/${card.account_id}`}>{card.name}</Link>: <CardOwedUnknownReason unknown={card} />
    </p>
  ));
  if (n === 0 && !loading) return unknown ?? <p className="muted">{t("groupPage.creditCardLanes.noCards")}</p>;
  return (
    <div data-select-list="" className={styles.frame}>
      {/* A CSS-grid of subgrid rows with a drawn lane column: a real <table> would fight the layout. */}
      {/* react-doctor-disable-next-line react-doctor/prefer-tag-over-role */}
      <div className={styles.lanes} role="table" aria-busy={loading || undefined}>
        <div className={cn(styles.row, styles.head)} data-list-head="" role="row">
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
            <span className={cn(styles.owed, "mono")}>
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
                    <i className={styles.swatch} style={{ background: dataFill(entityCss(card.color_rgb)) }} aria-hidden />
                    {card.name}
                  </Link>
                  <span className={styles.sub}>
                    {card.previous == null ? BLANK : card.previous.paid ? (
                      <span className={styles.paid}>
                        <span aria-hidden="true" data-arrow="">
                          ✓{" "}
                        </span>
                        {t("groupPage.creditCardLanes.paidMonth", { month: formatMonthShortLabel(card.previous.billing_month) })}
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
                  <Lane card={card} axis={data.axis} />
                </span>
              </div>
            ))}
      </div>
      {unknown}
    </div>
  );
}
