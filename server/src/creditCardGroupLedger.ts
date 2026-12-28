import { cacheKeyCcLedgerGroup } from "./cacheFamilies.js";
import { getAggregationCached } from "./cacheRegistry.js";
import { markJsonResponseCacheable } from "./jsonResponse.js";
import { cardStatementGapSpans } from "./cards/cardStatementGaps.js";
import { db, dbInTransaction } from "./db.js";
import type { CcCloseSource } from "./cards/facturacion.js";
import type {
  CcBillingDetailMonthRow,
  CcBillingDetailStatementRow,
  CcFacturacionBarParts,
  CcFacturacionServedRow,
  CcFacturacionStream,
} from "./ccBillingViews.js";
import {
  creditCardInstallmentsResponse,
  type CcInstallmentsTotals,
  type CcCupoSnapshot,
} from "./creditCardInstallments.js";
import {
  buildCcHistorialChartSeries,
  overlayBillingDetailMonthLines,
  type CcFacturadoBarSegments,
  type CcHistorialChartOptions,
  type CcHistorialChartPoint,
  type CcHistorialMonthLines,
} from "./creditCardChartSeries.js";
import { ccHistorialLinesAtMonthEndsInUnit } from "./ccInstallmentDebtDaily.js";
import { ccLedgerMonthEndIso } from "./ccInstallmentLedgerDb.js";
import { roundToCurrency, sumInCurrency } from "./displayUnits.js";
import { facturacionDeudaFrameByStream } from "./ccBillingViews.js";
import { planStreamAmountInFrame } from "./cards/planStreamFrame.js";
import { convertCurrency } from "./rates.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { listLiabilitiesTabAccountRows } from "./liabilityTabAccounts.js";
import { cardNavRetired } from "./cards/lifecycle.js";

type CcLedgerResponse = ReturnType<typeof creditCardInstallmentsResponse>;

/** The group payload (`CcGroupLedgerResponse`): the merge in `unit`, which `billing_currency` names. */
export type CcGroupLedgerResponse = CcLedgerResponse & { unit: string };

function sumNullable(a: number | null | undefined, b: number | null | undefined): number | null {
  if (a == null && b == null) return null;
  return (a ?? 0) + (b ?? 0);
}

/**
 * CC masters a Pasivos-side group page sums: every operational master for the Pasivos root, and for
 * a credit-card liability group (the credit-card group or any group nested under it) the masters in
 * its subtree, in the Pasivos card order. Any other slug has none. The daily historial block
 * (`ccDailyHistorialBlock.ts`) and the lanes (`ccGroupLanes.ts`) read the same list, so the D↔M
 * toggle and the page keep one membership.
 */
export function resolveCcMasterAccountIds(portfolioGroupSlug: string): number[] {
  const cards = listLiabilitiesTabAccountRows("credit_card").map((r) => r.account_id);
  if (portfolioGroupSlug === "liabilities") return cards;
  const group = db
    .prepare(`SELECT id, liability_kind FROM liability_groups WHERE slug = ?`)
    .get(portfolioGroupSlug) as { id: number; liability_kind: string | null } | undefined;
  if (group == null || group.liability_kind !== "credit_card") return [];
  const members = new Set(
    (
      db
        .prepare(
          `WITH RECURSIVE sub(id) AS (
             SELECT ?
             UNION SELECT i.child_group_id FROM liability_group_items i JOIN sub ON i.group_id = sub.id
             WHERE i.item_kind = 'group'
           )
           SELECT i.account_id FROM liability_group_items i JOIN sub ON i.group_id = sub.id
           WHERE i.item_kind = 'account'`
        )
        .all(group.id) as { account_id: number }[]
    ).map((r) => r.account_id)
  );
  return cards.filter((id) => members.has(id));
}

const CLOSE_SOURCE_RANK: Record<CcCloseSource, number> = {
  statement: 3,
  feed: 2,
  announced: 1,
  estimated: 0,
};

function weakerCloseSource(a: CcCloseSource, b: CcCloseSource): CcCloseSource {
  return CLOSE_SOURCE_RANK[a] <= CLOSE_SOURCE_RANK[b] ? a : b;
}

/** Two streams of one currency summed: every figure (each card's billing amount at its own rate); the rate is left to {@link agreedRates}. */
function sumStreams(a: CcFacturacionStream, b: CcFacturacionStream): CcFacturacionStream {
  return {
    currency: a.currency,
    facturado: sumNullable(a.facturado, b.facturado),
    cuota_a_pagar: sumNullable(a.cuota_a_pagar, b.cuota_a_pagar),
    deuda_en_cuotas: sumNullable(a.deuda_en_cuotas, b.deuda_en_cuotas),
    billing_amount: sumNullable(a.billing_amount, b.billing_amount),
    rate: null,
    rate_source: null,
  };
}

/**
 * Two members' streams, per currency (each already in the group's currency: its first stream is the
 * members' frame streams in it), the others by currency. Their rates are the month's ({@link agreedRates}).
 */
function mergeStreams(prev: readonly CcFacturacionStream[], row: readonly CcFacturacionStream[]): CcFacturacionStream[] {
  if (prev[0]?.currency !== row[0]?.currency) {
    throw new Error(`credit-card group ledger: members' first streams are in ${prev[0]?.currency} and ${row[0]?.currency}; convert before merging`);
  }
  const out = prev.map((st) => ({ ...st }));
  for (const st of row) {
    const i = out.findIndex((o) => o.currency === st.currency);
    if (i < 0) out.push({ ...st });
    else out[i] = sumStreams(out[i]!, st);
  }
  return [out[0]!, ...out.slice(1).sort((a, b) => a.currency.localeCompare(b.currency))];
}

/** The merged month's streams, each naming a rate only when every member's that has one names the same. */
function agreedRates(merged: CcFacturacionServedRow, members: readonly CcFacturacionServedRow[]): CcFacturacionServedRow {
  const streams = merged.streams.map((st) => {
    const rated = members.flatMap((m) => m.streams.filter((s) => s.currency === st.currency && s.rate != null));
    const first = rated[0];
    const agree = first != null && rated.every((s) => s.rate === first.rate && s.rate_source === first.rate_source);
    return { ...st, rate: agree ? first.rate : null, rate_source: agree ? first.rate_source : null };
  });
  return { ...merged, streams };
}

/** Every field of a facturación row, each merged by its own rule in {@link mergeFacturacionRow}. */
const FACTURACION_ROW_FIELDS = new Set<string>([
  "billing_month",
  "close_date",
  "close_date_iso",
  "pay_by",
  "pay_by_iso",
  "pay_by_source",
  "streams",
  "facturado_total",
  "facturado_incomplete",
  "cuota_a_pagar",
  "deuda_en_cuotas",
  "is_open_month",
  "is_provisional_close",
  "is_next_cycle",
  "close_date_source",
  "provisional_estimate_total",
] satisfies (keyof CcFacturacionServedRow)[]);

/** A member's row as the merge sees it: a field without a merge rule throws, never takes the first member's value. */
function checkedFacturacionRow(row: CcFacturacionServedRow): CcFacturacionServedRow {
  for (const k of Object.keys(row)) {
    if (!FACTURACION_ROW_FIELDS.has(k)) throw new Error(`credit-card group ledger: no merge rule for facturación field «${k}»`);
  }
  return row;
}

/** The group's month is closed once its last card closes. */
function latestClose(a: CcFacturacionServedRow, b: CcFacturacionServedRow): Pick<CcFacturacionServedRow, "close_date" | "close_date_iso"> {
  const { close_date, close_date_iso } = a.close_date_iso >= b.close_date_iso ? a : b;
  return { close_date, close_date_iso };
}

/** The first of the cards' pay-bys: the day the group's month starts to be due. A printed one names a day two share. */
function earliestPayBy(a: CcFacturacionServedRow, b: CcFacturacionServedRow): Pick<CcFacturacionServedRow, "pay_by" | "pay_by_iso" | "pay_by_source"> {
  const takeA =
    a.pay_by_iso == null || b.pay_by_iso == null
      ? a.pay_by_iso != null
      : a.pay_by_iso !== b.pay_by_iso
        ? a.pay_by_iso < b.pay_by_iso
        : a.pay_by_source === "statement";
  const { pay_by, pay_by_iso, pay_by_source } = takeA ? a : b;
  return { pay_by, pay_by_iso, pay_by_source };
}

/** Two members' rows of one billing month, field by field (every field listed: no spread), whichever comes first. */
function mergeFacturacionRow(prev: CcFacturacionServedRow, row: CcFacturacionServedRow): CcFacturacionServedRow {
  return {
    billing_month: prev.billing_month,
    ...latestClose(prev, row),
    ...earliestPayBy(prev, row),
    streams: mergeStreams(prev.streams, row.streams),
    facturado_total: sumNullable(prev.facturado_total, row.facturado_total),
    ...(prev.facturado_incomplete || row.facturado_incomplete ? { facturado_incomplete: true as const } : {}),
    cuota_a_pagar: sumNullable(prev.cuota_a_pagar, row.cuota_a_pagar),
    deuda_en_cuotas: sumNullable(prev.deuda_en_cuotas, row.deuda_en_cuotas),
    is_open_month: prev.is_open_month || row.is_open_month,
    // Provisional while any member still awaits its statement; its estimate is only
    // meaningful per card, so a merged month carries the Σ when every member has one.
    is_provisional_close: prev.is_provisional_close || row.is_provisional_close,
    // The next cycle only while no member has the month open (cards close on different days).
    is_next_cycle: (prev.is_next_cycle || row.is_next_cycle) && !(prev.is_open_month || row.is_open_month),
    // The weaker evidence wins, so a merged row never claims more certainty than a member.
    close_date_source: weakerCloseSource(prev.close_date_source, row.close_date_source),
    provisional_estimate_total:
      prev.provisional_estimate_total != null && row.provisional_estimate_total != null
        ? prev.provisional_estimate_total + row.provisional_estimate_total
        : null,
  };
}

function mergeFacturaciones(ledgers: CcLedgerResponse[]): CcFacturacionServedRow[] {
  const byMonth = new Map<string, CcFacturacionServedRow[]>();
  for (const ledger of ledgers) {
    for (const member of ledger.facturaciones ?? []) {
      const row = checkedFacturacionRow(member);
      const members = byMonth.get(row.billing_month);
      if (members) members.push(row);
      else byMonth.set(row.billing_month, [row]);
    }
  }
  // A stream the members name only by rates that disagree is left with nothing in the merged row.
  const hasAnything = (st: CcFacturacionStream) =>
    [st.facturado, st.billing_amount, st.cuota_a_pagar, st.deuda_en_cuotas, st.rate].some((v) => v != null);
  return [...byMonth.values()]
    .map((members) => agreedRates(members.reduce(mergeFacturacionRow), members))
    .map((row) => ({ ...row, streams: row.streams.filter((st, i) => i === 0 || hasAnything(st)) }))
    .sort((a, b) => b.billing_month.localeCompare(a.billing_month));
}

/**
 * A merged month's «Total facturado»: every member's facturado, a member the plan only projects
 * contributing its cuota a pagar — the figure the table shows for it on its own (≈ cuota). Summing
 * the facturados alone dropped a projected card's cuotas from a month another card had already
 * opened (2026-10: ·6666's 3x.xxx missing beside ·3333's open facturación), so the group table
 * read below the historial bars. Null only when no member has billed the month.
 */
function mergedTotalFacturado(
  a: CcBillingDetailStatementRow,
  b: CcBillingDetailStatementRow
): number | null {
  if (a.total_facturado == null && b.total_facturado == null) return null;
  // A card with nothing known of its bill adds nothing (its cuotas would read as its bill): the row says it is incomplete.
  const part = (r: CcBillingDetailStatementRow) => r.total_facturado ?? (r.facturado_incomplete ? 0 : r.cuota_a_pagar_next_mes);
  return part(a) + part(b);
}

/** A member's row without its own month frame: the merged row takes the group's (`mergeCreditCardLedgers`). */
function statementRowOf(row: CcBillingDetailMonthRow): CcBillingDetailStatementRow {
  const { cupo_en_cuotas: _cupo, balance_total: _balance, ...statement } = row;
  return statement;
}

/**
 * The members' rows summed per month in the STATEMENT frame. The month frame (the table's «deuda
 * en cuotas» / «balance total») is never summed from the members' rows: a member's lines were
 * sampled on its own and a month one member lacks would drop out of the sum. The merged rows take
 * the group's own lines — the map its chart is drawn from — so the merged row equals the group
 * chart point by construction.
 */
function mergeBillingDetail(ledgers: CcLedgerResponse[]): CcBillingDetailStatementRow[] {
  const byMonth = new Map<string, CcBillingDetailStatementRow>();
  for (const ledger of ledgers) {
    for (const monthRow of ledger.billing_detail_by_month ?? []) {
      const row = statementRowOf(monthRow);
      const prev = byMonth.get(row.billing_month);
      if (!prev) {
        byMonth.set(row.billing_month, row);
        continue;
      }
      const asOfKind =
        prev.as_of_kind === "statement" || row.as_of_kind === "statement" ? "statement" : "manual";
      const asOfDate =
        prev.as_of_date.localeCompare(row.as_of_date) >= 0 ? prev.as_of_date : row.as_of_date;
      byMonth.set(row.billing_month, {
        billing_month: row.billing_month,
        as_of_date: asOfDate,
        as_of_kind: asOfKind,
        total_facturado_actual: sumNullable(
          prev.total_facturado_actual,
          row.total_facturado_actual
        ),
        total_facturado: mergedTotalFacturado(prev, row),
        cupo_statement: prev.cupo_statement + row.cupo_statement,
        cuota_a_pagar_next_mes:
          prev.cuota_a_pagar_next_mes + row.cuota_a_pagar_next_mes,
        balance_statement: prev.balance_statement + row.balance_statement,
        ...(prev.projected === true && row.projected === true ? { projected: true } : {}),
        ...(prev.provisional === true || row.provisional === true ? { provisional: true } : {}),
        ...(prev.facturado_incomplete || row.facturado_incomplete ? { facturado_incomplete: true as const } : {}),
      });
    }
  }
  return [...byMonth.values()].sort((a, b) => b.billing_month.localeCompare(a.billing_month));
}

function mergeInstallmentHistory(ledgers: CcLedgerResponse[]) {
  const byMonth = new Map<
    string,
    {
      month: string;
      remaining_balance: number;
      installment_payments: number;
      ledger_remaining_installments?: number;
    }
  >();
  for (const ledger of ledgers) {
    for (const row of ledger.installment_history_months ?? []) {
      const prev = byMonth.get(row.month);
      if (!prev) {
        byMonth.set(row.month, { ...row });
        continue;
      }
      byMonth.set(row.month, {
        month: row.month,
        remaining_balance: prev.remaining_balance + row.remaining_balance,
        installment_payments: prev.installment_payments + row.installment_payments,
        ledger_remaining_installments:
          (prev.ledger_remaining_installments ?? 0) +
          (row.ledger_remaining_installments ?? 0),
      });
    }
  }
  return [...byMonth.values()].sort((a, b) => b.month.localeCompare(a.month));
}

function mergeTotals(ledgers: CcLedgerResponse[]): CcInstallmentsTotals {
  const total_remaining_principal = ledgers.reduce(
    (sum, l) => sum + (l.totals.total_remaining_principal ?? 0),
    0
  );
  const byMonth = new Map<string, number>();
  for (const l of ledgers) {
    const m = l.totals.next_calendar_month;
    const t = l.totals.next_calendar_month_total;
    if (m && t != null && t > 0) {
      byMonth.set(m, (byMonth.get(m) ?? 0) + t);
    }
  }
  const months = [...byMonth.keys()].sort();
  const next_calendar_month = months[0] ?? null;
  return {
    total_remaining_principal,
    next_calendar_month,
    next_calendar_month_total: next_calendar_month
      ? (byMonth.get(next_calendar_month) ?? null)
      : null,
  };
}

/**
 * Group credit line = Σ over the active masters that carry a snapshot. `total` is null as soon
 * as one contributing master has no configured cupo (a missing limit is not 0), `used` sums what
 * is known, and `billing_month` is the masters' common open month (null when they differ).
 */
function mergeCupo(ledgers: CcLedgerResponse[]): CcCupoSnapshot | undefined {
  const active = ledgers.filter((l) => l.cupo != null && !cardNavRetired(l.account_id));
  if (active.length === 0) return undefined;
  let total: number | null = 0;
  let used: number | null = null;
  for (const l of active) {
    const c = l.cupo!;
    total = total != null && c.total != null ? total + c.total : null;
    if (c.used != null) used = (used ?? 0) + c.used;
  }
  return {
    total,
    used,
    available: total != null && used != null ? total - used : null,
    billing_month: mergeOpenBillingMonth(ledgers),
  };
}

function mergeOpenBillingMonth(ledgers: CcLedgerResponse[]): string | null {
  const active = ledgers.filter(
    (l) => l.open_billing_month != null && !cardNavRetired(l.account_id)
  );
  if (active.length === 0) return null;
  const first = active[0]!.open_billing_month!;
  return active.every((l) => l.open_billing_month === first) ? first : null;
}

/**
 * Merge per-master CC ledger payloads into one group-shaped response. `opts.linesForMonths`
 * carries the historial chart's two lines for the merged months (the members' daily walks summed
 * at each month-end — `creditCardGroupLedgerResponse` passes it); it is sampled once, the chart
 * plots it and the merged detalle rows take their month frame from it. Without it the merged
 * statement-frame column is plotted and the rows' month frame is null. The historial's bars are
 * always the Σ of the members' own bars.
 */
export function mergeCreditCardLedgers(
  ledgers: CcLedgerResponse[],
  opts?: CcHistorialChartOptions
): CcLedgerResponse {
  if (ledgers.length === 0) {
    throw new Error("mergeCreditCardLedgers: no member ledger to merge (an empty group is `emptyGroupLedger`)");
  }
  if (ledgers.length === 1) {
    const { pending_cuota_purchases: _perCard, ...only } = ledgers[0]!;
    return { ...only, account_id: 0 };
  }
  return mergeLedgerRows(ledgers, opts);
}

/** A group with no card master: an empty ledger in the display unit. */
function emptyGroupLedger(unit: string): CcLedgerResponse {
  return {
    account_id: 0,
    billing_currency: unit,
    has_installment_ledger: false,
    has_imported_statements: false,
    meta: null,
    purchases: [],
    active_purchases_max_installments: 0,
    purchases_completed: [],
    months: [],
    by_currency: [],
    totals: {
      total_remaining_principal: 0,
      next_calendar_month_total: null,
      next_calendar_month: null,
    },
  };
}

/**
 * The group-shaped merge of one or more members already in one currency: their facturaciones,
 * month detail, plan history, totals and cupo summed, the historial drawn from the Σ of their bars
 * (and from `opts.linesForMonths`' lines). Card-only parts (purchases, cuota months, the glance)
 * are not carried.
 */
function mergeLedgerRows(ledgers: CcLedgerResponse[], opts?: CcHistorialChartOptions): CcLedgerResponse {
  const billingCurrency = ledgers[0]!.billing_currency;
  for (const l of ledgers) {
    if (l.billing_currency !== billingCurrency) {
      throw new Error(`credit-card group ledger: member ${l.account_id} is in ${l.billing_currency}, another in ${billingCurrency}; convert before merging`);
    }
  }
  const associated = new Set<string>();
  for (const l of ledgers) {
    for (const last4 of l.associated_card_last4s ?? []) {
      associated.add(last4);
    }
  }

  const facturaciones = mergeFacturaciones(ledgers);
  const installment_history_months = mergeInstallmentHistory(ledgers);
  const mergedDetail = mergeBillingDetail(ledgers);
  let lines: ReadonlyMap<string, CcHistorialMonthLines> | null = null;
  const sampler = opts?.linesForMonths;
  const historial_chart = buildCcHistorialChartSeries(
    installment_history_months,
    mergedDetail,
    facturaciones.map((row) => groupBarParts(row, billingCurrency)),
    {
      ...opts,
      linesForMonths: sampler ? (months) => (lines = sampler(months)) : undefined,
      memberSeries: ledgers.map((l) => l.historial_chart ?? []),
    }
  );
  return roundedToUnit({
    account_id: 0,
    billing_currency: billingCurrency,
    has_installment_ledger: ledgers.some((l) => l.has_installment_ledger),
    has_imported_statements: ledgers.some((l) => l.has_imported_statements),
    meta: null,
    purchases: [],
    active_purchases_max_installments: 0,
    purchases_completed: [],
    months: [],
    by_currency: [],
    totals: mergeTotals(ledgers),
    installment_history_months,
    facturaciones,
    billing_detail_by_month: overlayBillingDetailMonthLines(mergedDetail, lines),
    historial_chart,
    open_billing_month: mergeOpenBillingMonth(ledgers),
    cupo: mergeCupo(ledgers),
    associated_card_last4s: [...associated].sort(),
  }, billingCurrency);
}

/**
 * A merged row's bar parts. A group's bars are its members' own (`memberSeries`), so only the row's
 * totals are read from these (the historial's balance fallback).
 */
function groupBarParts(row: CcFacturacionServedRow, unit: string): CcFacturacionBarParts {
  const [own, ...others] = row.streams;
  return {
    billing_month: row.billing_month,
    facturado_total: row.facturado_total,
    incomplete: row.facturado_incomplete === true,
    streams_total: sumInCurrency(row.streams.map((st) => st.billing_amount ?? 0), unit),
    frame_facturado: own?.facturado ?? null,
    frame_cuotas: own?.cuota_a_pagar ?? null,
    cuotas: row.cuota_a_pagar,
    others: others.map((st) => ({ currency: st.currency, amount: st.facturado, billing_amount: st.billing_amount })),
  };
}

/** A member's frame amounts in the display unit: each figure at the mid rate of its own day. */
export type MemberConverter = {
  /** Rounded to the unit's smallest coin; `ymd` after today reads today's rate. */
  amount: (v: number, ymd: string) => number;
  nullable: (v: number | null, ymd: string) => number | null;
  /** A rate (frame units per non-frame unit) as unit per non-frame unit, unrounded. */
  rate: (v: number | null, ymd: string) => number | null;
};

export function memberConverter(accountId: number, frame: string, unit: string, today: string): MemberConverter {
  const mid = (v: number, ymd: string): number => {
    const day = ymd < today ? ymd : today;
    const out = convertCurrency(v, frame, unit, day, { side: "mid" });
    if (out == null || !Number.isFinite(out)) {
      throw new Error(`credit-card group ledger: card ${accountId} has no ${frame}→${unit} rate on or before ${day}`);
    }
    return out;
  };
  const amount = (v: number, ymd: string) => roundToCurrency(mid(v, ymd), unit);
  return {
    amount,
    nullable: (v, ymd) => (v == null ? null : amount(v, ymd)),
    rate: (v, ymd) => (v == null ? null : mid(v, ymd)),
  };
}

/**
 * The day a member's facturación converts at: its close for a facturación that has closed (a
 * figure of the past, the stored mid on that day), today for the open month, a next cycle and
 * anything closing today or later.
 */
function facturacionRateDay(row: CcFacturacionServedRow, today: string): string {
  return row.is_open_month || row.is_next_cycle || row.close_date_iso >= today ? today : row.close_date_iso;
}

/**
 * A member's facturaciones and historial in the display unit (`memberLedgerInUnit`), with the
 * converter and the day each billing month converts at. A month with a facturación draws the bar
 * its converted row builds (`memberFacturacionInUnit`: the same per-stream figures, so the bar adds
 * up to the row's `facturado_total` exactly); any other month (projected, detail only) converts its
 * frame bar on the month's day.
 */
function memberInUnit(ledger: CcLedgerResponse, unit: string, today: string) {
  const c = memberConverter(ledger.account_id, ledger.billing_currency, unit, today);
  const frameRows = ledger.facturaciones ?? [];
  const factByMonth = new Map(frameRows.map((f) => [f.billing_month, f] as const));
  const detailByMonth = new Map((ledger.billing_detail_by_month ?? []).map((d) => [d.billing_month, d] as const));
  const monthDay = (month: string): string => {
    const fact = factByMonth.get(month);
    if (fact) return facturacionRateDay(fact, today);
    const detail = detailByMonth.get(month);
    if (detail) return detail.projected === true || detail.as_of_date >= today ? today : detail.as_of_date;
    const end = ccLedgerMonthEndIso(month);
    return end < today ? end : today;
  };
  const barByMonth = new Map<string, CcFacturadoBarSegments>();
  const facturaciones: CcFacturacionServedRow[] = frameRows.map((f) => {
    const day = facturacionRateDay(f, today);
    const { bar, ...row } = memberFacturacionInUnit(ledger.account_id, f, ledger.billing_currency, unit, {
      amount: (v) => c.amount(v, day),
      rate: (v) => c.rate(v, day),
    });
    barByMonth.set(f.billing_month, bar);
    return { ...f, ...row, provisional_estimate_total: c.nullable(f.provisional_estimate_total, day) };
  });
  const historial_chart: CcHistorialChartPoint[] | undefined = ledger.historial_chart?.map((p) => {
    const day = monthDay(p.month);
    const bar = barByMonth.get(p.month);
    return {
      ...p,
      ...(bar ?? {
        facturado_cuotas: c.nullable(p.facturado_cuotas, day),
        facturado_rest: c.nullable(p.facturado_rest, day),
        other_streams_total: c.nullable(p.other_streams_total, day),
        other_streams: p.other_streams,
        facturado_total: c.nullable(p.facturado_total, day),
      }),
      cupo_en_cuotas: c.nullable(p.cupo_en_cuotas, day),
      balance_total: c.nullable(p.balance_total, day),
    };
  });
  return { c, monthDay, facturaciones, historial_chart };
}

/**
 * A member's historial points in the display unit, their bars as the group's monthly bars draw them
 * (`memberInUnit`): what the group's day-period block stacks on each close.
 */
export function memberHistorialInUnit(ledger: CcLedgerResponse, unit: string, today: string): CcHistorialChartPoint[] {
  if (ledger.billing_currency === unit) return ledger.historial_chart ?? [];
  return memberInUnit(ledger, unit, today).historial_chart ?? [];
}

/**
 * One member's ledger in the display unit, ready to merge: its facturaciones, month detail and
 * historial bars at each billing month's day (its facturación's close once closed, else today: an
 * open or projected month; a month with no facturación, its statement-frame date), its plan
 * history at the month's end, its cuotas ahead and cupo at today's mid (live where `rates.ts` has
 * one). Card-only parts (purchases, cuota months, the glance, the proxy) are dropped: the group
 * page reads them from each card's own page.
 */
export function memberLedgerInUnit(ledger: CcLedgerResponse, unit: string, today: string): CcLedgerResponse {
  const { c, monthDay, facturaciones, historial_chart } = memberInUnit(ledger, unit, today);
  const {
    purchases: _purchases,
    purchases_completed: _completed,
    hidden_cancelled_purchases: _hidden,
    months: _months,
    pending_cuota_purchases: _pending,
    glance: _glance,
    facturacion_proxy: _proxy,
    proxy_tickers: _tickers,
    meta: _meta,
    ...rest
  } = ledger;
  return {
    ...rest,
    billing_currency: unit,
    meta: null,
    purchases: [],
    active_purchases_max_installments: 0,
    purchases_completed: [],
    months: [],
    by_currency: [],
    totals: {
      total_remaining_principal: c.nullable(ledger.totals.total_remaining_principal, today),
      next_calendar_month: ledger.totals.next_calendar_month,
      next_calendar_month_total: c.nullable(ledger.totals.next_calendar_month_total, today),
    },
    facturaciones,
    billing_detail_by_month: ledger.billing_detail_by_month?.map((d) => {
      const day = monthDay(d.billing_month);
      return {
        ...d,
        total_facturado_actual: c.nullable(d.total_facturado_actual, day),
        total_facturado: c.nullable(d.total_facturado, day),
        cupo_statement: c.amount(d.cupo_statement, day),
        cuota_a_pagar_next_mes: c.amount(d.cuota_a_pagar_next_mes, day),
        balance_statement: c.amount(d.balance_statement, day),
        cupo_en_cuotas: c.nullable(d.cupo_en_cuotas, day),
        balance_total: c.nullable(d.balance_total, day),
      };
    }),
    installment_history_months: ledger.installment_history_months?.map((h) => {
      const day = monthDay(h.month);
      return {
        ...h,
        remaining_balance: c.amount(h.remaining_balance, day),
        installment_payments: c.amount(h.installment_payments, day),
        ...(h.ledger_remaining_installments != null
          ? { ledger_remaining_installments: c.amount(h.ledger_remaining_installments, day) }
          : {}),
      };
    }),
    historial_chart,
    cupo:
      ledger.cupo == null
        ? ledger.cupo
        : {
            ...ledger.cupo,
            total: c.nullable(ledger.cupo.total, today),
            used: c.nullable(ledger.cupo.used, today),
            available: c.nullable(ledger.cupo.available, today),
          },
  };
}

/**
 * One member's facturación in the display unit `unit`, built per stream: the frame stream's figures
 * converted on the row's rate day, a stream natively in the unit at its own figures (never its
 * statement-frame conversion: a dollar-billed amount shown in dollars is its dollars), and every other
 * stream's frame figures (its billing amount, and its cuotas and «deuda en cuotas» as the row counts
 * them in the frame) converted on the same day. The frame stream and the stream in the unit form the
 * unit's stream (first); any other keeps its own figures with its billing amount and rate converted.
 * The row's totals are the SUM of the streams' amounts in the unit (never the frame total at one
 * rate), so Σ `billing_amount` = `facturado_total` holds by construction.
 */
function memberFacturacionInUnit(
  accountId: number,
  f: CcFacturacionServedRow,
  frame: string,
  unit: string,
  c: { amount: (v: number) => number; rate: (v: number | null) => number | null }
): Pick<CcFacturacionServedRow, "streams" | "facturado_total" | "cuota_a_pagar" | "deuda_en_cuotas"> & { bar: CcFacturadoBarSegments } {
  const [own, ...rest] = f.streams;
  if (own?.currency !== frame) throw new Error(`credit-card group ledger: a facturación's first stream is in ${own?.currency}, its card bills in ${frame}`);
  const nullable = (v: number | null) => (v == null ? null : c.amount(v));
  const inUnit = rest.find((st) => st.currency === unit) ?? null;
  const others = rest.filter((st) => st.currency !== unit);
  const ctx = `credit-card group ledger: card ${accountId}'s facturación ${f.billing_month}`;

  // The stream in the unit as the row counts it in the frame, taken out of the row's frame totals.
  let unitCuotaInFrame = 0;
  let unitDeudaInFrame = 0;
  if (inUnit) {
    if (inUnit.cuota_a_pagar != null) {
      unitCuotaInFrame =
        inUnit.rate != null
          ? roundToCurrency(inUnit.cuota_a_pagar * inUnit.rate, frame)
          : planStreamAmountInFrame(accountId, unit, inUnit.cuota_a_pagar, f.billing_month, `${ctx} ${unit.toUpperCase()} cuotas`, frame);
    }
    if (inUnit.deuda_en_cuotas != null) {
      // The row's «deuda en cuotas» is Σ its streams' frame values: with the stream in the unit the only
      // other stream owing cuotas, its frame value is what the row owes beyond the frame stream's.
      const owing = rest.filter((st) => st.deuda_en_cuotas != null);
      unitDeudaInFrame =
        owing.length === 1
          ? roundToCurrency((f.deuda_en_cuotas ?? 0) - (own.deuda_en_cuotas ?? 0), frame)
          : (facturacionDeudaFrameByStream(accountId, f.billing_month).get(unit) ??
            (() => {
              throw new Error(`${ctx}: owes ${unit.toUpperCase()} cuotas the cupo frame does not list`);
            })());
    }
  }
  // Every other stream's cuotas and «deuda en cuotas» in the frame: the row's less the frame stream's and the unit's.
  const othersCuotaInFrame = roundToCurrency((f.cuota_a_pagar ?? 0) - (own.cuota_a_pagar ?? 0) - unitCuotaInFrame, frame);
  const othersDeudaInFrame = roundToCurrency((f.deuda_en_cuotas ?? 0) - (own.deuda_en_cuotas ?? 0) - unitDeudaInFrame, frame);
  if (others.every((st) => st.cuota_a_pagar == null) && othersCuotaInFrame !== 0) {
    throw new Error(`${ctx}: ${othersCuotaInFrame} of its cuotas in the frame belong to no stream`);
  }
  if (others.every((st) => st.deuda_en_cuotas == null) && othersDeudaInFrame !== 0) {
    throw new Error(`${ctx}: ${othersDeudaInFrame} of its deuda en cuotas in the frame belongs to no stream`);
  }

  const first: CcFacturacionStream = {
    currency: unit,
    facturado: sumInUnit(nullable(own.facturado), inUnit?.facturado ?? null, unit),
    cuota_a_pagar: sumInUnit(nullable(own.cuota_a_pagar), inUnit?.cuota_a_pagar ?? null, unit),
    deuda_en_cuotas: sumInUnit(nullable(own.deuda_en_cuotas), inUnit?.deuda_en_cuotas ?? null, unit),
    billing_amount: sumInUnit(nullable(own.billing_amount), inUnit?.facturado ?? null, unit),
    rate: null,
    rate_source: null,
  };
  const streams: CcFacturacionStream[] = [
    first,
    ...others.map((st) => ({ ...st, billing_amount: nullable(st.billing_amount), rate: c.rate(st.rate) })),
  ];
  const total = (frameTotal: number | null, parts: readonly (number | null)[]): number | null =>
    frameTotal == null ? null : sumInCurrency(parts.map((v) => v ?? 0), unit);
  const facturado_total = total(f.facturado_total, streams.map((st) => st.billing_amount));

  // Every other stream's cuotas in the frame, one by one: the remainder when one stream owes them,
  // else each at the rate the row shows it at, which must add up to the remainder.
  const othersOwing = others.filter((st) => st.cuota_a_pagar != null);
  const otherCuotaInFrame = new Map<string, number>();
  if (othersOwing.length === 1) {
    otherCuotaInFrame.set(othersOwing[0]!.currency, othersCuotaInFrame);
  } else if (othersOwing.length > 1) {
    for (const st of othersOwing) {
      otherCuotaInFrame.set(
        st.currency,
        st.rate != null
          ? roundToCurrency(st.cuota_a_pagar! * st.rate, frame)
          : planStreamAmountInFrame(accountId, st.currency, st.cuota_a_pagar!, f.billing_month, `${ctx} ${st.currency.toUpperCase()} cuotas`, frame)
      );
    }
    const sum = sumInCurrency([...otherCuotaInFrame.values()], frame);
    if (sum !== othersCuotaInFrame) {
      throw new Error(`${ctx}: its other streams' cuotas add up to ${sum} in the frame, the row counts ${othersCuotaInFrame}`);
    }
  }

  // The historial bar in the unit, from the same per-stream unit figures as the row: «Facturado» the
  // frame stream's non-cuota part, «cuotas» every billing stream's cuotas, «otras monedas» each other
  // stream's (the stream in the unit at its own figures) non-cuota part. Its cuotas cancel out, so its
  // total is Σ the streams' billing amounts in the unit — the row's `facturado_total`.
  const cuotaParts: number[] = [];
  let frameRest: number | null = null;
  if (own.billing_amount != null) {
    const cuotaU = nullable(own.cuota_a_pagar) ?? 0;
    cuotaParts.push(cuotaU);
    frameRest = sumInCurrency([c.amount(own.billing_amount), -cuotaU], unit);
  }
  const otherBars: { currency: string; amount: number | null; inUnit: number | null }[] = [];
  for (const st of rest) {
    if (st.facturado == null && st.billing_amount == null) continue;
    const nativeCuota = st.cuota_a_pagar ?? 0;
    const amount = st.facturado == null || nativeCuota === 0 ? st.facturado : roundToCurrency(st.facturado - nativeCuota, st.currency);
    let inUnitPart: number | null = null;
    if (st.currency === unit) {
      if (st.facturado != null) {
        cuotaParts.push(nativeCuota);
        inUnitPart = amount;
      }
    } else if (st.billing_amount != null) {
      const cuotaU = otherCuotaInFrame.has(st.currency) ? c.amount(otherCuotaInFrame.get(st.currency)!) : 0;
      cuotaParts.push(cuotaU);
      inUnitPart = sumInCurrency([c.amount(st.billing_amount), -cuotaU], unit);
    }
    otherBars.push({ currency: st.currency, amount, inUnit: inUnitPart });
  }
  const cuotas = sumInCurrency(cuotaParts, unit);
  const otherParts = otherBars.map((o) => o.inUnit).filter((v): v is number => v != null);
  const otherAmounts = otherBars.filter((o) => o.amount != null).map((o) => ({ currency: o.currency, amount: o.amount! }));
  const segments = {
    facturado_cuotas: cuotas > 0 ? cuotas : null,
    facturado_rest: frameRest,
    other_streams_total: otherParts.length > 0 ? sumInCurrency(otherParts, unit) : null,
  };
  const present = [segments.facturado_cuotas, segments.facturado_rest, segments.other_streams_total].filter((v): v is number => v != null);
  const bar: CcFacturadoBarSegments = {
    ...segments,
    other_streams: otherAmounts.length > 0 ? otherAmounts : null,
    facturado_total: present.length > 0 ? sumInCurrency(present, unit) : null,
    ...(f.facturado_incomplete ? { facturado_incomplete: true as const } : {}),
  };
  if (facturado_total != null && (bar.facturado_total ?? 0) !== facturado_total) {
    throw new Error(`${ctx}: its bar adds up to ${bar.facturado_total} in ${unit}, its row bills ${facturado_total}`);
  }
  return {
    streams,
    facturado_total,
    cuota_a_pagar: total(f.cuota_a_pagar, [first.cuota_a_pagar, othersCuotaInFrame === 0 ? 0 : c.amount(othersCuotaInFrame)]),
    deuda_en_cuotas: total(f.deuda_en_cuotas, [first.deuda_en_cuotas, othersDeudaInFrame === 0 ? 0 : c.amount(othersDeudaInFrame)]),
    bar,
  };
}

/** Two figures of one stream in `unit`, summed to its coin (null when both are). */
function sumInUnit(a: number | null, b: number | null, unit: string): number | null {
  if (a == null && b == null) return null;
  return sumInCurrency([a ?? 0, b ?? 0], unit);
}

/**
 * A group row's facturado is its streams' (`CcFacturacionDto.streams`): Σ `billing_amount` =
 * `facturado_total` on every row that states one, else the merge or a member's conversion is wrong.
 */
function assertGroupRowsAddUp(rows: readonly CcFacturacionServedRow[] | undefined, unit: string, ctx: string): void {
  for (const row of rows ?? []) {
    if (row.facturado_total == null) continue;
    const sum = sumInCurrency(row.streams.map((st) => st.billing_amount ?? 0), unit);
    if (sum !== row.facturado_total) {
      throw new Error(`${ctx}: facturación ${row.billing_month}'s streams bill ${sum} in ${unit}, its total is ${row.facturado_total}`);
    }
  }
}

/**
 * A merge with its sums rounded to the smallest coin of its currency `unit` (each member's figures
 * are, their float sums need not be: 185,85 summed from cents reads 185,85000000000002). A non-frame
 * amount rounds to its own currency's coin, rates stay as they are.
 */
function roundedToUnit(merged: CcLedgerResponse, unit: string): CcLedgerResponse {
  const r = (v: number) => roundToCurrency(v, unit);
  const rn = (v: number | null) => (v == null ? null : r(v));
  return {
    ...merged,
    totals: {
      ...merged.totals,
      total_remaining_principal: rn(merged.totals.total_remaining_principal),
      next_calendar_month_total: rn(merged.totals.next_calendar_month_total),
    },
    facturaciones: merged.facturaciones?.map((f) => ({
      ...f,
      streams: f.streams.map((x) => {
        // A stream's own figures to its currency's coin (the first stream's currency is the unit).
        const own = (v: number | null) => (v == null ? null : roundToCurrency(v, x.currency));
        return {
          ...x,
          facturado: own(x.facturado),
          cuota_a_pagar: own(x.cuota_a_pagar),
          deuda_en_cuotas: own(x.deuda_en_cuotas),
          billing_amount: rn(x.billing_amount),
        };
      }),
      facturado_total: rn(f.facturado_total),
      cuota_a_pagar: rn(f.cuota_a_pagar),
      deuda_en_cuotas: rn(f.deuda_en_cuotas),
      provisional_estimate_total: rn(f.provisional_estimate_total),
    })),
    billing_detail_by_month: merged.billing_detail_by_month?.map((d) => ({
      ...d,
      total_facturado_actual: rn(d.total_facturado_actual),
      total_facturado: rn(d.total_facturado),
      cupo_statement: r(d.cupo_statement),
      cuota_a_pagar_next_mes: r(d.cuota_a_pagar_next_mes),
      balance_statement: r(d.balance_statement),
      cupo_en_cuotas: rn(d.cupo_en_cuotas),
      balance_total: rn(d.balance_total),
    })),
    installment_history_months: merged.installment_history_months?.map((h) => ({
      ...h,
      remaining_balance: r(h.remaining_balance),
      installment_payments: r(h.installment_payments),
      ...(h.ledger_remaining_installments != null ? { ledger_remaining_installments: r(h.ledger_remaining_installments) } : {}),
    })),
    historial_chart: merged.historial_chart?.map((p) => ({
      ...p,
      facturado_cuotas: rn(p.facturado_cuotas),
      facturado_rest: rn(p.facturado_rest),
      other_streams_total: rn(p.other_streams_total),
      facturado_total: rn(p.facturado_total),
      cupo_en_cuotas: rn(p.cupo_en_cuotas),
      balance_total: rn(p.balance_total),
    })),
    cupo:
      merged.cupo == null
        ? merged.cupo
        : { ...merged.cupo, total: rn(merged.cupo.total), used: rn(merged.cupo.used), available: rn(merged.cupo.available) },
  };
}

/**
 * `GET /api/portfolio-groups/:slug/cc-ledger?unit=`. Each member's figures are converted from its
 * own billing frame (its card payload's `billing_currency`) into `unit` before they are merged
 * (`memberLedgerInUnit`), and the historial's two lines are sampled in `unit`
 * (`ccHistorialLinesAtMonthEndsInUnit`); `billing_currency` then names the unit. A member whose
 * frame is the unit is not converted, so with every frame the unit the merge is the raw one.
 * Cached per group and unit under `cc.ledger|`, like each card's ledger it is merged from
 * (`creditCardInstallmentsResponse`).
 */
export function creditCardGroupLedgerResponse(portfolioGroupSlug: string, unit: string): CcGroupLedgerResponse {
  if (dbInTransaction()) return buildCreditCardGroupLedgerResponse(portfolioGroupSlug, unit);
  return getAggregationCached(cacheKeyCcLedgerGroup(portfolioGroupSlug, unit), () =>
    markJsonResponseCacheable(buildCreditCardGroupLedgerResponse(portfolioGroupSlug, unit))
  );
}

/**
 * The members merged in `unit`: a member whose frame is the unit is merged as it is, any other is
 * converted first (`memberLedgerInUnit`); the sums are rounded to the unit's coin (`mergeLedgerRows`).
 */
export function mergeMembersInUnit(
  ledgers: CcLedgerResponse[],
  unit: string,
  today: string,
  opts?: CcHistorialChartOptions
): CcLedgerResponse {
  const members = ledgers.map((l) => (l.billing_currency === unit ? l : memberLedgerInUnit(l, unit, today)));
  const merged = ledgers.every((l) => l.billing_currency === unit) ? mergeCreditCardLedgers(ledgers, opts) : mergeLedgerRows(members, opts);
  assertGroupBarsAddUp(members, merged.facturaciones, unit, "credit-card group ledger");
  return merged;
}

/**
 * A merged facturación's «Total facturado» is its members' bars: Σ of the bars of the members that
 * bill the month (each member's bar adds up to its row) = the merged row's `facturado_total`. The
 * group's bar also stacks a member the plan only projects there (no row), which the row leaves out.
 */
function assertGroupBarsAddUp(
  members: readonly CcLedgerResponse[],
  rows: readonly CcFacturacionServedRow[] | undefined,
  unit: string,
  ctx: string
): void {
  for (const row of rows ?? []) {
    if (row.facturado_total == null) continue;
    const bars: number[] = [];
    let drawn = true;
    for (const m of members) {
      const own = m.facturaciones?.find((f) => f.billing_month === row.billing_month);
      if (own?.facturado_total == null) continue;
      // A member that draws no historial at all has no bar to hold to its row.
      if (m.historial_chart == null) drawn = false;
      const point = m.historial_chart?.find((p) => p.month === row.billing_month);
      bars.push(point?.facturado_total ?? 0);
    }
    if (!drawn) continue;
    const sum = sumInCurrency(bars, unit);
    if (sum !== row.facturado_total) {
      throw new Error(`${ctx}: facturación ${row.billing_month}'s members' bars add up to ${sum} in ${unit}, its total is ${row.facturado_total}`);
    }
  }
}

function buildCreditCardGroupLedgerResponse(portfolioGroupSlug: string, unit: string): CcGroupLedgerResponse {
  const masterIds = resolveCcMasterAccountIds(portfolioGroupSlug);
  if (masterIds.length === 0) {
    return { ...emptyGroupLedger(unit), unit };
  }
  const today = chileCalendarTodayYmd();
  const ledgers = masterIds.map((id) => creditCardInstallmentsResponse(id));
  const members = ledgers.map((l) => ({ accountId: l.account_id, frame: l.billing_currency }));
  const opts: CcHistorialChartOptions = {
    linesForMonths: (months) => ccHistorialLinesAtMonthEndsInUnit(members, months, today, unit),
  };
  const merged = mergeMembersInUnit(ledgers, unit, today, opts);
  if (merged.billing_currency !== unit) {
    throw new Error(`credit-card group ledger ${portfolioGroupSlug}: merged in ${merged.billing_currency}, asked for ${unit}`);
  }
  assertGroupRowsAddUp(merged.facturaciones, unit, `credit-card group ledger ${portfolioGroupSlug}`);
  // The one member's own, or none: a merge does not carry them.
  const statement_gaps = cardStatementGapSpans(masterIds);
  return { ...merged, ...(statement_gaps.length > 0 ? { statement_gaps } : {}), unit };
}
