import { CARD_BILLING_CURRENCY } from "./cards/cardCurrencies.js";
import { cacheKeyCcLedgerGroup } from "./cacheFamilies.js";
import { getAggregationCached } from "./cacheRegistry.js";
import { markJsonResponseCacheable } from "./jsonResponse.js";
import { db, dbInTransaction } from "./db.js";
import type { CcCloseSource } from "./cards/facturacion.js";
import type {
  CcBillingDetailMonthRow,
  CcBillingDetailStatementRow,
  CcFacturacionRow,
  CcFacturadoForeign,
} from "./ccBillingViews.js";
import {
  creditCardInstallmentsResponse,
  type CcInstallmentsTotals,
  type CcCupoSnapshot,
} from "./creditCardInstallments.js";
import {
  buildCcHistorialChartSeries,
  overlayBillingDetailMonthLines,
  type CcHistorialChartOptions,
  type CcHistorialMonthLines,
} from "./creditCardChartSeries.js";
import { ccHistorialLinesAtMonthEndsClp } from "./ccInstallmentDebtDaily.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { listLiabilitiesTabAccountRows } from "./liabilityTabAccounts.js";
import { cardNavRetired } from "./cards/lifecycle.js";

type CcLedgerResponse = ReturnType<typeof creditCardInstallmentsResponse>;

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

function mergedForeignRate(
  a: CcFacturadoForeign,
  b: CcFacturadoForeign
): Pick<CcFacturadoForeign, "rate" | "rate_source"> {
  if (a.rate == null) return { rate: b.rate, rate_source: b.rate_source };
  if (b.rate == null) return { rate: a.rate, rate_source: a.rate_source };
  return a.rate === b.rate && a.rate_source === b.rate_source
    ? { rate: a.rate, rate_source: a.rate_source }
    : { rate: null, rate_source: null };
}

/**
 * Two members' foreign entries, per currency: amounts and pesos summed (each card's pesos are at its
 * own rate), a rate named only when the members agree (or just one bills in the currency).
 */
function mergeFacturadoForeign(
  prev: readonly CcFacturadoForeign[],
  row: readonly CcFacturadoForeign[]
): CcFacturadoForeign[] {
  const out = prev.map((f) => ({ ...f }));
  for (const f of row) {
    const i = out.findIndex((o) => o.currency === f.currency);
    if (i < 0) {
      out.push({ ...f });
      continue;
    }
    const a = out[i]!;
    out[i] = {
      currency: a.currency,
      amount: sumNullable(a.amount, f.amount),
      billing_amount: sumNullable(a.billing_amount, f.billing_amount),
      ...mergedForeignRate(a, f),
    };
  }
  return out;
}

/** Every field of a facturación row, each merged by its own rule in {@link mergeFacturacionRow}. */
const FACTURACION_ROW_FIELDS = new Set<string>([
  "billing_month",
  "close_date",
  "close_date_iso",
  "pay_by",
  "pay_by_iso",
  "pay_by_source",
  "facturado",
  "facturado_foreign",
  "facturado_total",
  "cuota_a_pagar",
  "deuda_en_cuotas",
  "is_open_month",
  "is_provisional_close",
  "is_next_cycle",
  "close_date_source",
  "provisional_estimate_total",
] satisfies (keyof CcFacturacionRow)[]);

/** A member's row as the merge sees it: a field without a merge rule throws, never takes the first member's value. */
function checkedFacturacionRow(row: CcFacturacionRow): CcFacturacionRow {
  for (const k of Object.keys(row)) {
    if (!FACTURACION_ROW_FIELDS.has(k)) throw new Error(`credit-card group ledger: no merge rule for facturación field «${k}»`);
  }
  return row;
}

/** Two members' rows of one billing month, field by field (every field listed: no spread). */
function mergeFacturacionRow(prev: CcFacturacionRow, row: CcFacturacionRow): CcFacturacionRow {
  return {
    billing_month: prev.billing_month,
    close_date: prev.billing_month >= row.billing_month ? prev.close_date : row.close_date,
    close_date_iso: prev.billing_month >= row.billing_month ? prev.close_date_iso : row.close_date_iso,
    pay_by: prev.pay_by ?? row.pay_by,
    pay_by_iso: prev.pay_by_iso ?? row.pay_by_iso,
    pay_by_source: prev.pay_by != null ? prev.pay_by_source : row.pay_by_source,
    facturado: sumNullable(prev.facturado, row.facturado),
    facturado_foreign: mergeFacturadoForeign(prev.facturado_foreign, row.facturado_foreign),
    facturado_total: sumNullable(prev.facturado_total, row.facturado_total),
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

function mergeFacturaciones(ledgers: CcLedgerResponse[]): CcFacturacionRow[] {
  const byMonth = new Map<string, CcFacturacionRow>();
  for (const ledger of ledgers) {
    for (const member of ledger.facturaciones ?? []) {
      const row = checkedFacturacionRow(member);
      const prev = byMonth.get(row.billing_month);
      byMonth.set(row.billing_month, prev ? mergeFacturacionRow(prev, row) : { ...row });
    }
  }
  return [...byMonth.values()].sort((a, b) => b.billing_month.localeCompare(a.billing_month));
}

/**
 * A merged month's «Total facturado»: every member's facturado, a member the plan only projects
 * contributing its cuota a pagar — the figure the table shows for it on its own (≈ cuota). Summing
 * the facturados alone dropped a projected card's cuotas from a month another card had already
 * opened (2026-10: ·0101's 3x.xxx missing beside ·0901's open facturación), so the group table
 * read below the historial bars. Null only when no member has billed the month.
 */
function mergedTotalFacturadoClp(
  a: CcBillingDetailStatementRow,
  b: CcBillingDetailStatementRow
): number | null {
  if (a.total_facturado == null && b.total_facturado == null) return null;
  return (
    (a.total_facturado ?? a.cuota_a_pagar_next_mes) +
    (b.total_facturado ?? b.cuota_a_pagar_next_mes)
  );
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
        total_facturado: mergedTotalFacturadoClp(prev, row),
        cupo_statement: prev.cupo_statement + row.cupo_statement,
        cuota_a_pagar_next_mes:
          prev.cuota_a_pagar_next_mes + row.cuota_a_pagar_next_mes,
        balance_statement: prev.balance_statement + row.balance_statement,
        ...(prev.projected === true && row.projected === true ? { projected: true } : {}),
        ...(prev.provisional === true || row.provisional === true ? { provisional: true } : {}),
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
    (sum, l) => sum + l.totals.total_remaining_principal,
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
    return {
      account_id: 0,
      billing_currency: CARD_BILLING_CURRENCY,
      has_installment_ledger: false,
      has_imported_statements: false,
      meta: null,
      purchases: [],
      active_purchases_max_installments: 0,
      purchases_completed: [],
      months: [],
      totals: {
        total_remaining_principal: 0,
        next_calendar_month_total: null,
        next_calendar_month: null,
      },
    };
  }
  if (ledgers.length === 1) {
    const { pending_cuota_purchases: _perCard, ...only } = ledgers[0]!;
    return { ...only, account_id: 0 };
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
    facturaciones,
    {
      ...opts,
      linesForMonths: sampler ? (months) => (lines = sampler(months)) : undefined,
      memberSeries: ledgers.map((l) => l.historial_chart ?? []),
    }
  );
  return {
    account_id: 0,
    billing_currency: CARD_BILLING_CURRENCY,
    has_installment_ledger: ledgers.some((l) => l.has_installment_ledger),
    has_imported_statements: ledgers.some((l) => l.has_imported_statements),
    meta: null,
    purchases: [],
    active_purchases_max_installments: 0,
    purchases_completed: [],
    months: [],
    totals: mergeTotals(ledgers),
    installment_history_months,
    facturaciones,
    billing_detail_by_month: overlayBillingDetailMonthLines(mergedDetail, lines),
    historial_chart,
    open_billing_month: mergeOpenBillingMonth(ledgers),
    cupo: mergeCupo(ledgers),
    associated_card_last4s: [...associated].sort(),
  };
}

/**
 * `GET /api/portfolio-groups/:slug/cc-ledger`. Cached per group under `cc.ledger|`, like each
 * card's ledger it is merged from (`creditCardInstallmentsResponse`).
 */
export function creditCardGroupLedgerResponse(portfolioGroupSlug: string): CcLedgerResponse {
  if (dbInTransaction()) return buildCreditCardGroupLedgerResponse(portfolioGroupSlug);
  return getAggregationCached(cacheKeyCcLedgerGroup(portfolioGroupSlug), () =>
    markJsonResponseCacheable(buildCreditCardGroupLedgerResponse(portfolioGroupSlug))
  );
}

function buildCreditCardGroupLedgerResponse(portfolioGroupSlug: string): CcLedgerResponse {
  const masterIds = resolveCcMasterAccountIds(portfolioGroupSlug);
  if (masterIds.length === 0) {
    return mergeCreditCardLedgers([]);
  }
  const ledgers = masterIds.map((id) => creditCardInstallmentsResponse(id));
  return mergeCreditCardLedgers(ledgers, {
    linesForMonths: (months) => ccHistorialLinesAtMonthEndsClp(masterIds, months, chileCalendarTodayYmd()),
  });
}
