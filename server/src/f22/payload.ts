/**
 * The /tax-return page payload: the local F22 for one año tributario as ordered rows (the client
 * only labels and formats them), plus the detail behind the draft's additions.
 */
import { bankInterestNotEstimated } from "./bankInterest.js";
import { fundGoalsNotEstimated } from "./estimates.js";
import { chileWallClockNow } from "../chileDate.js";
import { buildPayslipChecks, payrollWithholdingMonths, payrollWithholdingYear } from "../payslipChecks.js";
import { f22Settlement } from "../f22Settlements.js";
import { wholeYearWindow } from "../dateWindow.js";
import { db } from "../db.js";
import { missingDividends } from "../taxFacts/missingDividends.js";
import { portfolioStartYmd } from "../portfolioStart.js";
import { ART107_INR_FROM } from "./art107.js";
import { buildF22Draft } from "./draft.js";
import { PAYMENT_SECTION_CODES } from "./resident.js";
import type { F22Draft, F22ExcludedReason, F22LossOffsetSource, F22OffsetBalance } from "./types.js";
import type { TaxResidencyPeriod } from "../taxResidency.js";

export type F22RowSection =
  | "income"
  | "subtotal"
  | "deduction"
  | "tax"
  | "credit"
  | "result"
  | "memo"
  | "payment"
  | "other";

export type F22RowGroup = "income" | "base" | "tax" | "result" | "payment" | "other";

export type F22PayloadRow = {
  code: number;
  section: F22RowSection;
  /** The part of the list the code is drawn in; the groups follow ROW_LAYOUT's order. */
  group: F22RowGroup;
  filed: number | null;
  informed: number | null;
  draft: number | null;
  /** Both filed and draft present and different (never the payment section, which the draft leaves to the SII). */
  changed: boolean;
  /** Draft less filed whenever both state the code (0 when they agree); null when either is missing, and in the payment section. */
  difference: number | null;
  /** Informed by a third party and ≠ filed. */
  informed_mismatch: boolean;
  /** The third-party figure is unlike the value it stands beside: the filed one, or the draft's in a year with no filed form. */
  informed_differs: boolean;
  /** Listed by the «differences» view and marked in the list: a changed code, or one whose third-party figure differs. */
  flagged: boolean;
  /** Every source that states the code (filed, informed, draft) states the same value. */
  sources_agree: boolean;
  /** The draft's value is the app's estimate of a code a third party reports later. */
  estimated: boolean;
  /** Why a non-resident year does not declare the code a third party informed (the excluded items' reasons; empty otherwise). */
  not_declared: F22ExcludedReason[];
};

/** Display order of the codes this taxpayer's return uses; any other stored code is appended as `other`. */
const ROW_LAYOUT: readonly [number, F22RowSection][] = [
  [1098, "income"],
  [1030, "income"],
  [547, "memo"],
  [494, "memo"],
  [770, "memo"],
  [110, "income"],
  [105, "income"],
  [1849, "memo"],
  [955, "income"],
  [161, "memo"],
  [155, "income"],
  [1869, "memo"],
  [152, "income"],
  [1878, "memo"],
  [1032, "income"],
  [1104, "income"],
  [748, "income"],
  [1901, "income"],
  [169, "income"],
  [1809, "memo"],
  [1813, "memo"],
  [1814, "memo"],
  [1815, "memo"],
  [1816, "memo"],
  [158, "subtotal"],
  [750, "deduction"],
  [751, "memo"],
  [170, "subtotal"],
  [157, "tax"],
  [32, "tax"],
  [76, "credit"],
  [34, "tax"],
  [951, "tax"],
  [952, "tax"],
  [1829, "tax"],
  [1830, "tax"],
  [833, "credit"],
  [136, "credit"],
  [1637, "credit"],
  [162, "credit"],
  [1018, "credit"],
  [746, "credit"],
  [610, "credit"],
  [198, "credit"],
  [304, "result"],
  [900, "result"],
  [305, "result"],
  [31, "result"],
];

/** The list's groups: income through the sub total (158), the deductions and the base (170), taxes and credits, the result. */
const GROUP_STARTS: readonly [number, F22RowGroup][] = [
  [1098, "income"],
  [750, "base"],
  [157, "tax"],
  [304, "result"],
];

const ROW_GROUP: ReadonlyMap<number, F22RowGroup> = (() => {
  const starts = new Map(GROUP_STARTS);
  const out = new Map<number, F22RowGroup>();
  let group: F22RowGroup | null = null;
  for (const [code] of ROW_LAYOUT) {
    group = starts.get(code) ?? group;
    if (group == null) throw new Error(`F22 row layout: code ${code} comes before the first group`);
    out.set(code, group);
  }
  return out;
})();

/**
 * How a code's three sources compare. `changed` needs filed and draft and never marks the payment
 * section (the draft leaves it to the SII); `sources_agree` holds while every source that states
 * the code states one value, so a code only the draft has agrees. The third-party figure is read
 * against the filed value, or against the draft's in a year with no filed form (the year being
 * prepared), and a code is `flagged` when the draft changes it or that figure differs.
 */
export function f22RowComparison(
  section: F22RowSection,
  filed: number | null,
  informed: number | null,
  draft: number | null
): Pick<F22PayloadRow, "changed" | "difference" | "informed_mismatch" | "informed_differs" | "flagged" | "sources_agree"> {
  const changed = section !== "payment" && filed != null && draft != null && draft !== filed;
  const stated = [filed, informed, draft].filter((v): v is number => v != null);
  const beside = filed ?? draft;
  const informedDiffers = informed != null && beside != null && informed !== beside;
  return {
    changed,
    difference: section !== "payment" && filed != null && draft != null ? draft - filed : null,
    informed_mismatch: informed != null && filed != null && informed !== filed,
    informed_differs: informedDiffers,
    flagged: changed || informedDiffers,
    sources_agree: stated.every((v) => v === stated[0]),
  };
}

/**
 * The reasons a non-resident year leaves out each code a third party informed (the excluded items'
 * `codes`), in the items' order: what a code row says under its concept.
 */
export function f22NotDeclaredByCode(excluded: readonly { reason: F22ExcludedReason; codes: readonly number[] }[]): Map<number, F22ExcludedReason[]> {
  const out = new Map<number, F22ExcludedReason[]>();
  for (const x of excluded) {
    for (const c of x.codes) {
      const reasons = out.get(c) ?? [];
      if (!reasons.includes(x.reason)) reasons.push(x.reason);
      out.set(c, reasons);
    }
  }
  return out;
}

/**
 * Every año tributario from the one declaring the portfolio's first year through the current
 * one (next April's, for this year's income), plus any older year with a filed form — newest
 * first. A year needs no form to be listed: its filed column is then empty.
 */
export function availableF22TaxYears(todayYmd: string = chileWallClockNow().ymd): number[] {
  const current = Number(todayYmd.slice(0, 4)) + 1;
  const first = Number(portfolioStartYmd().slice(0, 4)) + 1;
  const filed = (db.prepare(`SELECT DISTINCT tax_year FROM sii_f22_filed`).all() as { tax_year: number }[]).map(
    (r) => r.tax_year
  );
  const years = new Set(filed);
  for (let y = first; y <= current; y++) years.add(y);
  return [...years].sort((a, b) => b - a);
}

export function filedTaxYears(): number[] {
  return (db.prepare(`SELECT DISTINCT tax_year FROM sii_f22_filed`).all() as { tax_year: number }[]).map((r) => r.tax_year);
}

/** Account names by id, for the detail tables (a tax-lot disposal names its account by id only). */
function accountNamesById(): Map<number, string> {
  const rows = db.prepare(`SELECT id, name FROM accounts`).all() as { id: number; name: string }[];
  return new Map(rows.map((r) => [r.id, r.name]));
}

function offsetBalancePayload(o: F22OffsetBalance) {
  return {
    gains_clp: o.gainsClp,
    losses_clp: o.lossesClp,
    deducted_clp: o.deductedClp,
    unused_loss_clp: o.unusedLossClp,
    taxed_gain_clp: o.taxedGainClp,
    tax_effect_clp: o.taxEffectClp,
  };
}

type LossOffsetItem = { source: F22LossOffsetSource; kind: "sale" | "rest" | "total"; date: string | null; name: string | null; result_clp: number };

/**
 * What makes up the year's result in the loss offset, source by source: each crypto sale, foreign
 * share sale and estimated fund redemption with its result in December pesos, then for what a
 * source has with no sale behind it here (dividends, interest, an art. 107 fund's distributions, a
 * filed or informed figure, the dollars' exchange result) one `rest` row after its sales, or one
 * `total` row when it lists none. A source's rows add up
 * to its part's gain less loss (foreign shares: their own net, which the pool takes only when positive).
 */
export function lossOffsetItems(d: Pick<F22Draft, "crypto" | "foreignShares" | "lossOffset">): LossOffsetItem[] {
  const out: LossOffsetItem[] = [];
  const mode = d.foreignShares.defaultMode;
  const listed: Partial<Record<F22LossOffsetSource, LossOffsetItem[]>> = {
    crypto: d.crypto.sales.map((s) => ({
      source: "crypto",
      kind: "sale",
      date: s.date,
      name: s.coin.replace(/-USD$/, ""),
      result_clp: Math.round(s.gainDecemberClp),
    })),
    foreign_shares: d.foreignShares.disposals.map((s) => ({
      source: "foreign_shares",
      kind: "sale",
      date: s.date,
      name: s.accountName,
      result_clp: Math.round(s.resultClp[mode]),
    })),
    funds_interest: d.lossOffset.fundRedemptions.map((r) => ({
      source: "funds_interest",
      kind: "sale",
      date: r.date,
      name: r.accountName,
      result_clp: r.resultClp,
    })),
  };
  for (const part of d.lossOffset.parts) {
    const rows = [...(listed[part.source] ?? [])].sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""));
    const net = part.source === "foreign_shares" ? Math.round(d.foreignShares.totalClp[mode]) : part.gainClp - part.lossClp;
    const rest = net - rows.reduce((s, r) => s + r.result_clp, 0);
    out.push(...rows);
    if (rest !== 0 && Math.abs(rest) > rows.length) out.push({ source: part.source, kind: rows.length > 0 ? "rest" : "total", date: null, name: null, result_clp: rest });
  }
  return out;
}

/**
 * What the monthly withholding counts for: the year's IGC on the year's whole base (157 on 170),
 * less the withheld impuesto único actualizado (162, line 46) and the form's other credits, is the
 * IGC determined (304); the other retentions and taxes of the form (198, 1830, 900, …) take it to
 * the year's result (305: positive to pay, negative refunded). Null where the draft computes no IGC
 * (no base, a non-resident year).
 */
function payrollWithholdingYearSettlement(d: ReturnType<typeof buildF22Draft>) {
  if (!d.taxComputed || d.regime === "nonresident") return null;
  const v = (c: number) => d.draft[c] ?? 0;
  const withheld = v(162);
  const igc = v(157);
  const determined = v(304);
  const result = v(305);
  return {
    taxable_base_clp: v(170),
    igc_clp: igc,
    withheld_clp: withheld,
    /** 136, 1637, 1018, 610, 746: what 304 subtracts besides 162. */
    other_credits_clp: igc - withheld - determined,
    igc_determined_clp: determined,
    /** 305 − 304: the fee retentions (198) subtracted, the art. 107 tax (1830) and contributions (900) added. */
    other_items_clp: result - determined,
    result_clp: result,
  };
}

export function buildF22Payload(taxYear: number) {
  const todayYmd = chileWallClockNow().ymd;
  const d = buildF22Draft(taxYear, todayYmd);
  const accountNames = accountNamesById();
  const accountName = (id: number) => {
    const name = accountNames.get(id);
    if (name == null) throw new Error(`F22 payload: no account ${id}`);
    return name;
  };
  const all = new Set([...Object.keys(d.filed ?? {}), ...Object.keys(d.informed), ...Object.keys(d.draft)].map(Number));
  const layout = new Map<number, F22RowSection>([
    ...ROW_LAYOUT,
    ...PAYMENT_SECTION_CODES.map((c) => [c, "payment"] as [number, F22RowSection]),
  ]);
  // A code only the draft has, at zero, says nothing (a year without crypto sales, dividends…).
  const chain = new Set(d.regime === "nonresident" ? [158, 32, 34, 305] : [158, 170, 157, 304, 305]);
  const shown = (c: number) =>
    d.filed?.[c] != null || d.informed[c] != null || (d.draft[c] ?? 0) !== 0 || (d.taxComputed && chain.has(c));
  for (const c of [...all]) if (!shown(c)) all.delete(c);
  const codes = [
    ...ROW_LAYOUT.map(([c]) => c).filter((c) => all.has(c)),
    ...PAYMENT_SECTION_CODES.filter((c) => all.has(c)),
    ...[...all].filter((c) => !layout.has(c)).sort((a, b) => a - b),
  ];
  const notDeclared = f22NotDeclaredByCode(d.excluded);
  const rows: F22PayloadRow[] = codes.map((code) => {
    const filed = d.filed?.[code] ?? null;
    const informed = d.informed[code] ?? null;
    const draft = d.draft[code] ?? null;
    const section = layout.get(code) ?? "other";
    return {
      code,
      section,
      group: section === "payment" ? "payment" : (ROW_GROUP.get(code) ?? "other"),
      filed,
      informed,
      draft,
      ...f22RowComparison(section, filed, informed, draft),
      estimated: d.estimatedCodes.includes(code),
      // A code the filed form states is declared there, whatever the draft leaves out.
      not_declared: filed == null ? (notDeclared.get(code) ?? []) : [],
    };
  });
  // The income tax determined: the IGC (304) plus, for a non-resident or a departure year, the Impuesto Adicional (34).
  const determined = (codes: Record<number, number> | null) => (codes == null ? null : (codes[304] ?? 0) + (codes[34] ?? 0));
  const windowPayload = (w: { fromYmd: string; throughYmd: string }) => ({ from: w.fromYmd, through: w.throughYmd });
  const residencyPeriod = (p: TaxResidencyPeriod) => ({ id: p.id, jurisdiction: p.jurisdiction, from: p.fromDate, to: p.toDate, note: p.note });
  const taxFiled = determined(d.filed);
  const taxDraft = d.taxComputed ? determined(d.draft) : null;
  const dividendRows = d.dividends.map((x) => ({
    date: x.date,
    net_usd: x.netUsd,
    gross_usd: x.grossUsd,
    withholding_usd: x.withholdingUsd,
    gross_clp: x.grossUsd == null ? null : x.grossUsd * d.yearEndObservado,
    withholding_clp: x.withholdingUsd == null ? null : x.withholdingUsd * d.yearEndObservado,
  }));
  return {
    tax_year: d.taxYear,
    income_year: d.incomeYear,
    provisional: d.provisional,
    base: d.base,
    regime: d.regime,
    residency: {
      regime: d.regime,
      declared: d.residency.year.declared,
      cl: d.residency.year.cl,
      us: d.residency.year.us,
      assumption: d.residency.assumption,
      periods: d.residency.year.periods.map(residencyPeriod),
      resident_window: d.residency.residentWindow == null ? null : windowPayload(d.residency.residentWindow),
      /** LIR art. 103's departure return (prorated brackets and credits) is not built: the resident part uses the full-year table. */
      art103_departure_return_built: false,
    },
    nonresident:
      d.nonresident == null
        ? null
        : {
            window: windowPayload(d.nonresident.window),
            tax_computed: d.nonresident.taxComputed,
            codes: Object.fromEntries(Object.entries(d.nonresident.codes).filter(([, v]) => v !== 0)),
            taxable_rent_clp: d.nonresident.rentals.taxableRentClp,
            exempt_rent_clp: d.nonresident.rentals.exemptRentClp,
            places: d.nonresident.rentals.places.map((p) => ({ slug: p.slug, label: p.label, dfl2: p.dfl2, credits: p.credits, rent_clp: p.rentClp })),
            art107: {
              sales: d.nonresident.art107.gains.disposals.length + d.nonresident.art107.gains.inrDisposals.length,
              result_clp: d.nonresident.art107.codes[1814],
              tax_clp: d.nonresident.art107.codes[1830],
            },
          },
    excluded: d.excluded.map((x) => ({ kind: x.kind, reason: x.reason, clp: x.clp, count: x.count, window: windowPayload(x.window) })),
    tax_computed: d.taxComputed,
    uta_clp: d.utaClp,
    uta_provisional: d.utaProvisional,
    salary: {
      months: d.salary.months,
      taxable_pay_clp: d.salary.taxablePayClp,
      withheld_tax_clp: d.salary.withheldTaxClp,
      incomplete_months: d.salary.incompleteMonths,
      provisional: d.salary.provisional,
    },
    fees: d.fees == null
      ? null
      : {
          receipts: d.fees.receipts,
          gross_clp: d.fees.grossClp,
          presumed_expenses_clp: d.fees.presumedExpensesClp,
          apv_clp: d.fees.apvClp,
          net_clp: d.fees.netClp,
          retention_clp: d.fees.retentionClp,
        },
    year_end_observado: d.yearEndObservado,
    settlement: f22Settlement(d.taxYear, d.filed),
    payroll_withholding: (() => {
      const checks = buildPayslipChecks();
      const months = payrollWithholdingMonths(d.incomeYear, checks);
      return {
        ...payrollWithholdingYear(d.incomeYear, checks),
        checked_payslips: months.length,
        differs: months.some((m) => m.differs),
        months,
        year: payrollWithholdingYearSettlement(d),
      };
    })(),
    rows,
    tax_filed: taxFiled,
    tax_draft: taxDraft,
    tax_difference: taxFiled != null && taxDraft != null ? taxDraft - taxFiled : null,
    changed_codes: rows.filter((r) => r.changed).length,
    flagged_codes: rows.filter((r) => r.flagged).length,
    crypto: {
      method: d.crypto.method,
      fee_policy: d.crypto.feePolicy,
      informed_sales_clp: d.cryptoInformedSalesClp,
      sales_clp: d.crypto.proceedsClp,
      gain_december_clp: d.crypto.gainDecemberClp,
      provisional: d.crypto.provisional,
      reajuste_to_month: d.crypto.reajusteToMonth,
      sales: d.crypto.sales.map((s) => ({
        date: s.date,
        coin: s.coin.replace(/-USD$/, ""),
        units: s.units,
        proceeds_clp: s.proceedsClp,
        cost_clp: s.costClp,
        cost_reajustado_clp: s.costReajustadoClp,
        gain_clp: s.gainClp,
        december_pct: s.decemberPct,
        gain_december_clp: s.gainDecemberClp,
      })),
    },
    dividends: dividendRows,
    dividends_gross_clp: dividendRows.reduce((a, x) => a + (x.gross_clp ?? 0), 0),
    dividends_pending: dividendRows.filter((x) => x.gross_usd == null).length,
    missing_dividends: missingDividends(wholeYearWindow(d.incomeYear)),
    funds_not_estimated: fundGoalsNotEstimated(d.incomeYear).map((g) => ({ account_id: g.accountId, name: g.accountName, first_day: g.firstDay })),
    bank_interest_not_estimated: bankInterestNotEstimated(d.taxYear, d.incomeYear, d.residency.residentWindow, todayYmd),
    loss_offset: {
      parts: d.lossOffset.parts.map((x) => ({ source: x.source, gain_clp: x.gainClp, loss_clp: x.lossClp })),
      items: lossOffsetItems(d),
      ...offsetBalancePayload(d.lossOffset),
    },
    foreign_share_offset: offsetBalancePayload(d.foreignShareOffset),
    foreign_shares: {
      default_mode: d.foreignShares.defaultMode,
      provisional: d.foreignShares.provisional,
      total_clp: d.foreignShares.totalClp,
      idpc_clp: d.foreignSharesIdpcClp,
      sales: d.foreignShares.disposals.map((s) => ({
        date: s.date,
        account_name: s.accountName,
        units: s.units,
        gain_usd: s.gainUsd,
        result_clp: s.resultClp,
      })),
    },
    art107: {
      lot_method: d.art107.gains.lotMethod,
      provisional: d.art107.gains.provisional,
      inr_from: ART107_INR_FROM,
      default_option: d.art107.gains.defaultOption,
      sales: [...d.art107.gains.disposals, ...d.art107.gains.inrDisposals]
        .sort((a, b) => a.date.localeCompare(b.date) || a.movementId - b.movementId)
        .map((s) => ({
          date: s.date,
          account_name: s.accountName,
          ticker: s.ticker,
          kind: s.kind,
          units: s.units,
          proceeds_clp: s.proceedsClp,
          cost_clp: s.costClp,
          cost_reajustado_clp: s.costReajustadoClp,
          cost_close_dec31_clp: s.costCloseDec31Clp,
          result_clp: s.resultClp,
          regime: s.regime,
        })),
      // Taxed (tax_10pct) sales only.
      totals_clp: d.art107.gains.totalClp,
      result_clp: d.art107.codes[1814],
      carried_loss_clp: d.art107.codes[1815],
      carried_loss_source: d.art107.carry.source,
      base_clp: d.art107.codes[1816],
      tax_clp: d.art107.codes[1830],
      informed_sales_clp: d.art107InformedSalesClp,
      informed_result_clp: d.art107InformedResultClp,
      distributions: d.art107Distributions.map((x) => ({
        date: x.date,
        account_name: x.accountName,
        amount_clp: x.amountClp,
      })),
      distributions_clp: d.art107DistributionsClp,
    },
    rentals: {
      provisional: d.rentals.provisional,
      places: d.rentals.places.map((p) => ({
        slug: p.slug,
        label: p.label,
        dfl2: p.dfl2,
        credits: p.credits,
        rent_clp: p.rentClp,
        property_tax_paid_clp: p.propertyTaxPaidClp,
      })),
      taxable_rent_clp: d.rentals.taxableRentClp,
      exempt_rent_clp: d.rentals.exemptRentClp,
      property_tax_credit: d.propertyTaxCredit == null
        ? null
        : {
            paid_clp: d.propertyTaxCredit.paidClp,
            cap_clp: d.propertyTaxCredit.capClp,
            credit_clp: d.propertyTaxCredit.creditClp,
          },
    },
    foreign_income: {
      salary: {
        provisional: d.foreignSalary.provisional,
        stubs: d.foreignSalary.stubs.length,
        income_usd: d.foreignSalary.incomeUsd,
        gross_clp: d.foreignSalary.grossClp,
        us_tax_usd: d.foreignSalary.usTaxUsd,
        us_tax_source: d.foreignSalary.usTaxSource,
        us_tax_clp: d.foreignSalary.usTaxClp,
        net_clp: d.foreignSalary.netClp,
        credit_clp: d.foreignSalary.creditClp,
        credit_cap_clp: d.foreignSalaryCredit?.capClp ?? null,
        credit_applied_clp: d.foreignSalaryCredit?.appliedClp ?? null,
      },
      interest: {
        lines: d.foreignInterest.lines.map((l) => ({ date: l.date, account_name: accountName(l.accountId), usd: l.usd })),
        usd: d.foreignInterest.usd,
        clp: d.foreignInterest.clp,
      },
    },
    foreign_fx: {
      route: d.foreignFx.route,
      posture: d.foreignFx.posture,
      purchase_cost: d.foreignFx.purchaseCost,
      provisional: d.foreignFx.reajusteIsEstimate,
      reajuste_to_month: d.foreignFx.reajusteToMonth,
      disposals: d.foreignFx.disposals.map((x) => ({
        date: x.date,
        account_name: accountName(x.accountId),
        currency: x.currency,
        amount: x.amount,
        purchase_dates: x.purchaseDates,
        proceeds_clp: x.proceedsClp,
        cost_clp: x.costClp,
        gain_clp: x.gainClp,
        december_pct: x.decemberPct,
        gain_december_clp: x.gainDecemberClp,
      })),
      fees: d.foreignFx.fees.map((x) => ({
        date: x.date,
        account_name: accountName(x.accountId),
        currency: x.currency,
        amount: x.amount,
        cost_lost_clp: x.costLostClp,
      })),
      fees_lost_clp: d.foreignFx.feesLostClp,
      deferred: d.foreignFx.deferred.map((x) => ({
        date: x.date,
        account_name: accountName(x.accountId),
        currency: x.currency,
        amount: x.amount,
        gain_clp: x.gainClp,
      })),
      deferred_clp: d.foreignFx.deferredClp,
      listed_lines: d.foreignFx.disposals.length + d.foreignFx.fees.length,
      by_currency: d.foreignFx.byCurrency.map((c) => ({
        currency: c.currency,
        disposals: c.disposals,
        result: c.resultClp,
        result_december: c.resultDecemberClp,
        fees_lost: c.feesLostClp,
        deferred: c.deferredClp,
      })),
      result_clp: d.foreignFx.resultClp,
      result_december_clp: d.foreignFx.resultDecemberClp,
      codes: {
        1901: d.foreignFx.codes[1901] ?? null,
        idpc_clp: d.foreignFx.codes.idpcClp ?? null,
        1032: d.foreignFx.codes[1032] ?? null,
        loss169: d.foreignFx.codes.loss169 ?? null,
      },
    },
  };
}
