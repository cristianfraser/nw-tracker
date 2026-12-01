import { Fragment, type CSSProperties } from "react";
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
        {formatPct(cupo.used_share * 100, 0)}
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

/** Where a label sits against its dot: centred, or held inside the lane at either edge. */
function edgeClass(share: number): string | undefined {
  if (share < 0.08) return styles.alignStart;
  if (share > 0.92) return styles.alignEnd;
  return undefined;
}

/**
 * A card's lane: the shared date axis with today marked and each event on its day — a close
 * (ring) and the pay-bys (filled), kind over the dot, amount under it. Two events closer than a
 * label's width go on two tiers so their labels never overlap (layout only).
 */
function Lane({ card, axis }: { card: CcGroupLaneCardDto; axis: CcGroupLanesResponse["axis"] }) {
  const { t } = useTranslation();
  const color = `rgb(${card.color_rgb})`;
  const placed: { e: CcGroupLaneEventDto; tier: 0 | 1 }[] = [];
  for (const e of card.events) {
    const prev = placed[placed.length - 1];
    placed.push({ e, tier: prev != null && prev.tier === 0 && e.share - prev.e.share < 0.16 ? 1 : 0 });
  }
  const kindLabel = (e: CcGroupLaneEventDto) =>
    e.kind === "close"
      ? t("accountDetail.creditCard.glance.closes")
      : e.days < 0
        ? t("groupPage.creditCardLanes.overdue")
        : t("accountDetail.creditCard.glance.payBy");
  return (
    <div className={styles.lane}>
      <div className={styles.rail} />
      <div className={styles.today} style={{ left: `${axis.today_share * 100}%` }} />
      {placed.map(({ e, tier }) => (
        <span
          key={`${e.kind}-${e.billing_month}`}
          className={cn(styles.event, tier === 1 && styles.tier1, edgeClass(e.share), e.kind === "pay_by" && e.days < 0 && styles.overdue)}
          style={{ left: `${e.share * 100}%`, "--lane-color": color } as CSSProperties}
          title={`${e.iso} · ${formatMonthShortLabel(e.billing_month)}${e.estimate ? ` · ${t("groupPage.creditCardLanes.estimateHint")}` : ""}`}
        >
          {/* Tier 0: kind over the dot, amount under it; tier 1: the dot, then amount and kind under it. */}
          {tier === 0 ? <em>{kindLabel(e)}</em> : null}
          <i className={e.kind === "close" ? styles.ring : styles.dot} aria-hidden />
          <b className="mono">
            {e.estimate ? "≈" : ""}
            {formatMoney({ value: e.amount, currency: card.billing_currency })}
          </b>
          {tier === 1 ? <em>{kindLabel(e)}</em> : null}
        </span>
      ))}
      <div className={styles.laneTicks} aria-hidden>
        {axis.ticks.map((tk) => (
          <span key={tk.iso} style={{ left: `${tk.share * 100}%` }}>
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
                <span key={tk.iso} style={{ left: `${tk.share * 100}%` }}>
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
                  <Lane card={card} axis={data.axis} />
                </span>
              </div>
            ))}
      </div>
    </div>
  );
}
