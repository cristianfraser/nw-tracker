import { minorAmountSql } from "./moneySql.js";
import { billingMonthForCcStatement } from "./cards/statementMonth.js";
import { isStatementSourceKind } from "./ccStatementSourceKind.js";
import { BILLS_CC_EXPENSE_SLUG, countsTowardCcExpenseGastosMes } from "./ccExpenseCategories.js";
import {
  listCcFacturadoFinancingLinks,
  type CcFacturadoFinancingLink,
} from "./ccFacturadoFinancingLinksDb.js";
import type { ExpenseDepositLinkDto } from "./expenseLineTypes.js";
import { splittableMortgageLinkOf } from "./expenseDepositLinks.js";
import { db } from "./db.js";
import { cardBillingCurrency } from "./cards/cardCurrencies.js";
import { planLineMoney } from "./cards/planLineMoney.js";
import { planRow } from "./cards/purchases.js";
import { currencyMinorDigits, fromMinorIn, isHomeCurrency, roundToCurrency, roundToMinorIn } from "./displayUnits.js";
import { resolveExpenseKey } from "./flows/flowKeyResolve.js";
import { ccInstallmentInterestForAccount, ccInstallmentPrintedPrincipalByPlan } from "./ccInstallmentInterest.js";
import { ccCuotaSplitForAccount } from "./ccIssuerForAccount.js";
import { splitPrincipalIntoCuotaAmounts } from "./cards/cuotaSplit.js";
import type { CcCuotaSplit } from "./ccIssuers.js";
import type { ExpenseLineProjected, ExpenseLineRefundLinked } from "./expenseLineTypes.js";

const PROJECTION_KEY_PREFIX = "financing-proj";

/** Whether a line's key is a projected cuota's (or the rest's) of a financed facturación: no bank row and no flow carries it. */
export function isFinancingProjectionKey(purchaseKey: string): boolean {
  return purchaseKey.startsWith(PROJECTION_KEY_PREFIX);
}

/**
 * Facturado-financing projection.
 *
 * A Lider (or other issuer) facturado paid in cuotas via one or more Santander installment
 * purchases is declared as a financing link (see ccFacturadoFinancingLinksDb.ts). For each link:
 *
 * - **Total mode:** the financed purchases keep their real categories in their purchase month;
 *   the financing installment purchases are suppressed (`gastos_scope: "excluded"`).
 * - **Cuotas mode:** the raw financed purchases and raw financing cuotas are hidden; each financed
 *   expense `L_i` is divided equally over the `n` distinct cuota billing months (`split_only`
 *   synthetic lines carrying `L_i`'s category), and the financing's cost — Σ cuotas minus the
 *   closed statement's `monto_facturado`, the pesos the cuotas actually paid — is added as a
 *   `bills` line per month so it isn't lost. Never Σ cuotas − Σ financed lines: cuotas the
 *   financed card billed inside that month stay on that card and a nota de crédito nets the
 *   facturado, so both would read as ± interest (the ·6666 August-2026 link printed 3x.xxx of
 *   phantom «bills» that way). No closed statement yet → no evidence of interest → no gap line.
 *
 * Projected slices are display derivations: their category is read from the source line at build
 * time, so they carry `category_statement_line_id` = the source's real statement line id and the
 * category PATCH targets that line (the synthetic ids here are not PATCHable). Gap lines have no
 * single source line and keep a null anchor. A link is in one currency: the financed card's frame,
 * which its financed purchases, its facturado and charges and the financing cuotas (plans of the
 * paying card, which the matcher took in that currency) all state. Every projected line is built in
 * it: on a peso card from the lines' pesos, as always (it drops the source's `billing_value`, which
 * the «card billing values» step states from the pesos); on any other card from the lines' frame
 * figures (`billing_value`), each line's money in that currency (`planLineMoney`: pesos at its day's
 * mid). A slice's `installment_total_clp` is the source expense's full amount in that currency, so
 * the table's «/$total» superscript reads like a plan cuota; gap lines carry none.
 *
 * Grand totals: total mode = `F` (Σ financed expenses); cuotas mode = `F` + the interest gap,
 * which is `T` (Σ financing cuotas) whenever the facturado consists of the financed purchase lines
 * alone.
 */

/**
 * Resolver for the facturado a link's financing paid (in the financed card's frame), injectable so the projection stays a
 * pure function of its inputs in tests. Null = no closed statement for that month yet.
 */
export type FacturadoFrameResolver = (
  financedAccountId: number,
  financedBillingMonth: string
) => number | null;

/**
 * The facturado reader of one account: its closed statements are read once, and every billing
 * month asked for is answered from them.
 *
 * A month's figure is the `monto_facturado` of the financed account's closed statement in its
 * billing frame (`cardBillingCurrency`) — what the financing actually paid, in the frame. Billing
 * month = the statement date's month, the same rule the expense lines use. Null while the month has
 * no closed statement (the open web-paste bucket is not one); duplicate copies of one statement
 * collapse on their identical total, but two closed statements that disagree on it throw when that
 * month is asked for — an inconsistent ledger, never something to average.
 */
export function statementFacturadosInFrame(accountId: number): (billingMonth: string) => number | null {
  const frame = cardBillingCurrency(accountId);
  const rows = db
    .prepare(
      `SELECT statement_date, period_to, source_kind, ${minorAmountSql("monto_facturado_minor", "currency")} AS monto_facturado FROM cc_statements
       WHERE account_id = ? AND currency = ? AND monto_facturado_minor IS NOT NULL`
    )
    .all(accountId, frame) as { statement_date: string; period_to: string | null; source_kind: string; monto_facturado: number }[];
  const totalsByMonth = new Map<string, Set<number>>();
  for (const r of rows) {
    if (!isStatementSourceKind(r.source_kind)) continue;
    const month = billingMonthForCcStatement(r);
    if (!month) continue;
    totalsByMonth.set(month, (totalsByMonth.get(month) ?? new Set<number>()).add(r.monto_facturado));
  }
  return (billingMonth) => {
    const totals = [...(totalsByMonth.get(billingMonth) ?? [])];
    if (totals.length > 1) {
      throw new Error(
        `account ${accountId} has ${totals.length} closed ${frame.toUpperCase()} statements with different monto_facturado for ${billingMonth}: ${totals.join(", ")}`
      );
    }
    return totals[0] ?? null;
  };
}

/** One month of {@link statementFacturadosInFrame}. */
export function statementFacturadoInFrameForBillingMonth(accountId: number, billingMonth: string): number | null {
  return statementFacturadosInFrame(accountId)(billingMonth);
}

/**
 * Distribute `total` of `currency` across `n` slots so the slots sum back exactly to `total`: in the
 * currency's coins (whole pesos; a dollar's cents).
 */
function splitEvenlyInCoins(total: number, n: number, currency: string): number[] {
  const coins = roundToMinorIn(total, currency);
  const out: number[] = [];
  let prev = 0;
  for (let k = 1; k <= n; k++) {
    const cum = Math.round((coins * k) / n);
    out.push(fromMinorIn(cum - prev, currency));
    prev = cum;
  }
  return out;
}

/**
 * A peso slice's money: its pesos and its dollars allocated by its share of the base line's pesos
 * (same FX date), so month slices sum back to the base's dollars; gap lines convert at the
 * anchor's implied rate the same way.
 */
function pesoSliceMoney(base: ExpenseLineProjected, amountClp: number): { amount_clp: number; amount_usd: null; amount_usd_at_expense: number | null } {
  let amountUsdAtExpense: number | null = null;
  if (base.amount_usd_at_expense != null) {
    if (base.amount_clp === 0) {
      throw new Error(
        `cannot project USD amounts from ${base.source}:${base.statement_line_id}: amount_clp is 0`
      );
    }
    amountUsdAtExpense = base.amount_usd_at_expense * (amountClp / base.amount_clp);
  }
  return { amount_clp: amountClp, amount_usd: null, amount_usd_at_expense: amountUsdAtExpense };
}

/** A card line's figure in the link's currency: its pesos on a peso card, else its billing value (stated by every line of such a card). */
function linkAmount(ln: ExpenseLineRefundLinked, frame: string, linkId: number): number {
  if (isHomeCurrency(frame)) return ln.amount_clp;
  const b = ln.billing_value;
  if (b == null || b.currency !== frame) {
    throw new Error(`financing link ${linkId}: card line ${ln.statement_line_id} states no ${frame.toUpperCase()} billing value`);
  }
  return b.value;
}

/** Base for synthetic projected-line ids — well below the -1e6 range used by installment totals. */
const PROJECTION_SYNTHETIC_ID_BASE = -1_000_000_000;

function makeProjectedLine(
  base: ExpenseLineProjected,
  /** The link's currency (the financed card's frame). */
  frame: string,
  overrides: {
    statementLineId: number;
    /** In `frame`. */
    amount: number;
    month: string;
    /** The financing card, whose facturación `month` is. */
    billingAccountId: number;
    cuotaCurrent: number;
    cuotaTotal: number;
    categorySlug: string;
    categoryUnique: boolean;
    /** Source line the category PATCH redirects to; null for gap lines (no single source). */
    categoryStatementLineId: number | null;
    /** Plan-style total for the «/$total» superscript: the source expense's amount (in `frame`); null for gap lines. */
    installmentTotal: number | null;
    merchant: string | null;
    merchantKey: string;
    purchaseKey: string;
    /** The purchase the line slices; null for gap lines. */
    sliceOfPurchaseKey: string | null;
    expenseDepositLinks?: ExpenseDepositLinkDto[];
  }
): ExpenseLineProjected {
  const occurredOn = `${overrides.month}-28`;
  return {
    ...base,
    billing_value: undefined,
    source: "cc",
    statement_line_id: overrides.statementLineId,
    expense_month: overrides.month,
    billing_month: overrides.month,
    billing_account_id: overrides.billingAccountId,
    purchase_month: overrides.month,
    occurred_on: occurredOn,
    purchase_on: occurredOn,
    statement_date: "",
    ...(isHomeCurrency(frame)
      ? pesoSliceMoney(base, overrides.amount)
      : planLineMoney(overrides.amount, frame, occurredOn, `financing projection of ${base.source}:${base.statement_line_id}`)),
    merchant: overrides.merchant,
    merchant_key: overrides.merchantKey,
    category_slug: overrides.categorySlug,
    category_unique: overrides.categoryUnique,
    installment_flag: 1,
    installment_total_clp: overrides.installmentTotal,
    nro_cuota_current: overrides.cuotaCurrent,
    nro_cuota_total: overrides.cuotaTotal,
    line_role: "installment_cuota",
    gastos_scope: "split_only",
    nota_credito_role: undefined,
    category_statement_line_id: overrides.categoryStatementLineId,
    purchase_key: overrides.purchaseKey,
    ...(overrides.sliceOfPurchaseKey != null ? { slice_of_purchase_key: overrides.sliceOfPurchaseKey } : {}),
    purchase_notes: "",
    expense_deposit_links: overrides.expenseDepositLinks,
  };
}

/**
 * Resolver for the interest a link's financing purchase (a plan's key, on the financing card) bills on
 * top of its principal, in the plan's currency; injectable so the projection stays a pure function of
 * its inputs in tests.
 */
export type FinancingInterestResolver = (financingAccountId: number, purchaseKey: string) => number;

/**
 * What one plan's cuotas bill on top of its principal, to the coin: Σ its cuotas − its principal as
 * printed (`printedPrincipal`, the principal every cuota line of it states; else its stored total).
 * A cuota the statements printed counts at its printed amount; a cuota not printed yet at the plan's
 * own split (`split`, the issuer's) of the principal — of the stored total for a plan printed with a
 * rate above zero, whose total is its cuotas with their interest (`ccInstallmentInterest.ts`). So a
 * plan without interest bills exactly its principal, whichever cuotas are printed, even when its
 * stored total is a coin off the printed principal: never a coin of «interest».
 */
export function planFinancingInterest(plan: {
  total: number;
  printedPrincipal: number | null;
  cuotas: number;
  /** The printed cuota amounts by cuota number (1..N). */
  printedByIndex: ReadonlyMap<number, number>;
  ratePositive: boolean;
  split: CcCuotaSplit;
  currency: string;
}): number {
  const principal = plan.printedPrincipal ?? plan.total;
  const projected = splitPrincipalIntoCuotaAmounts(
    plan.ratePositive ? plan.total : principal,
    plan.cuotas,
    currencyMinorDigits(plan.currency),
    plan.split
  );
  let sum = 0;
  for (let i = 1; i <= plan.cuotas; i++) sum += plan.printedByIndex.get(i) ?? projected[i - 1]!;
  return roundToCurrency(sum - principal, plan.currency);
}

/** The interest of the plans a financing purchase key names ({@link planFinancingInterest} each); throws when it names no plan. */
export function financingPurchaseInterest(financingAccountId: number, purchaseKey: string): number {
  const planIds = (resolveExpenseKey(db, purchaseKey)?.rows ?? [])
    .filter((r) => r.table === "cc_installment_purchases")
    .map((r) => r.id);
  if (planIds.length === 0) throw new Error(`financing purchase ${purchaseKey} on card ${financingAccountId} names no cuota plan`);
  const printedPrincipal = ccInstallmentPrintedPrincipalByPlan(financingAccountId).principal;
  const rated = new Set(ccInstallmentInterestForAccount(financingAccountId).map((p) => p.purchase_id));
  const split = ccCuotaSplitForAccount(financingAccountId);
  const selPrinted = db.prepare(
    `SELECT cuota_current, ${minorAmountSql("amount_minor", "currency")} AS amount FROM cc_installment_payments WHERE purchase_id = ? AND cuota_current >= 1`
  );
  let interest = 0;
  for (const id of planIds) {
    const plan = planRow(id);
    if (plan.account_id !== financingAccountId) {
      throw new Error(`financing purchase ${purchaseKey}: plan ${id} is on card ${plan.account_id}, not ${financingAccountId}`);
    }
    const printedByIndex = new Map(
      (selPrinted.all(id) as { cuota_current: number; amount: number }[]).map((r) => [r.cuota_current, r.amount])
    );
    interest += planFinancingInterest({
      total: plan.total_amount,
      printedPrincipal: printedPrincipal.get(id) ?? null,
      cuotas: plan.cuotas_totales,
      printedByIndex,
      ratePositive: rated.has(id),
      split,
      currency: plan.currency,
    });
  }
  return interest;
}

/**
 * Tag financed / financing lines with `gastos_scope` and append `split_only` projected cuota lines.
 * Returns a new array; input lines are copied (never mutated). No links → input returned as-is.
 */
export function applyCcFacturadoFinancingProjection(
  lines: readonly ExpenseLineRefundLinked[],
  links: CcFacturadoFinancingLink[] = listCcFacturadoFinancingLinks(),
  facturadoFor: FacturadoFrameResolver = statementFacturadoInFrameForBillingMonth,
  interestFor: FinancingInterestResolver = financingPurchaseInterest
): ExpenseLineProjected[] {
  if (links.length === 0) return [...lines];

  // Scope overrides keyed by array index, plus synthetic lines to append.
  const scopeByIndex = new Map<number, "total_only" | "excluded">();
  const projected: ExpenseLineProjected[] = [];
  let nextSyntheticId = PROJECTION_SYNTHETIC_ID_BASE;

  for (const link of links) {
    // The projection splits the lines against the financed card's facturado and the charges, all in
    // that card's frame: the link's currency (`linkAmount` reads each line in it).
    const frame = cardBillingCurrency(link.financed_account_id);
    const amt = (ln: ExpenseLineRefundLinked) => linkAmount(ln, frame, link.id);
    const financingKeys = new Set(
      link.financing.map((f) => `${f.account_id}|${f.purchase_key}`)
    );

    const financedIdx: number[] = [];
    const financingCuotaIdx: number[] = [];
    const financingAllIdx: number[] = [];

    lines.forEach((ln, i) => {
      const key = `${ln.account_id}|${ln.purchase_key}`;
      if (financingKeys.has(key)) {
        financingAllIdx.push(i);
        if (ln.line_role === "installment_cuota" && ln.nro_cuota_current !== 0 && ln.amount_clp > 0) {
          if (cardBillingCurrency(ln.account_id) !== frame) {
            throw new Error(
              `financing link ${link.id}: a financing cuota on card ${ln.account_id} (${cardBillingCurrency(ln.account_id).toUpperCase()}) pays a ${frame.toUpperCase()} facturado`
            );
          }
          financingCuotaIdx.push(i);
        }
        return;
      }
      if (
        ln.account_id === link.financed_account_id &&
        ln.billing_month === link.financed_billing_month &&
        ln.line_role === "purchase" &&
        ln.amount_clp > 0 &&
        countsTowardCcExpenseGastosMes(ln.category_slug, {
          installment_flag: ln.installment_flag,
          nro_cuota_current: ln.nro_cuota_current,
        })
      ) {
        financedIdx.push(i);
      }
    });

    if (financedIdx.length === 0 || financingCuotaIdx.length === 0) continue;

    // Distinct cuota billing months (the schedule), sorted, each with the financing card billing it.
    const months = [...new Set(financingCuotaIdx.map((i) => lines[i]!.billing_month))].sort();
    const billingCardOf = new Map<string, number>();
    for (const i of financingCuotaIdx) {
      const { billing_month: m, account_id: card } = lines[i]!;
      const seen = billingCardOf.get(m);
      if (seen != null && seen !== card) {
        throw new Error(`financing link ${link.id}: cuotas of ${m} billed by cards ${seen} and ${card}`);
      }
      billingCardOf.set(m, card);
    }
    const n = months.length;
    // Interest = what the financing plans bill on top of their principal, plan by plan, to the coin
    // (`planFinancingInterest`: printed cuotas as printed, the rest by the plan's split, less the
    // principal as printed) — never the cuota lines against the facturado, where a plan whose stored
    // total is a coin off its printed principal read as a peso of interest. Shown once the financed
    // month has a closed statement.
    const facturado = facturadoFor(link.financed_account_id, link.financed_billing_month);
    // A facturado paid partly in one charge (the matcher's `charges`, migration 297): the cuotas
    // financed only the rest, so each financed purchase spreads that share and keeps the remainder
    // in its own month, and interest is what the cuotas add on top of the financed principal.
    const paidOutright = (link.charges ?? []).reduce((s, c) => s + c.amount, 0);
    let financedShare = 1;
    if (paidOutright > 0) {
      if (facturado == null || facturado <= paidOutright) {
        throw new Error(
          `financing link ${link.id}: charges of ${paidOutright} paid outright but the facturado is ${facturado ?? "unknown"}`
        );
      }
      financedShare = (facturado - paidOutright) / facturado;
    }
    const gap =
      facturado == null
        ? 0
        : roundToCurrency(
            link.financing.reduce((s, f) => s + interestFor(f.account_id, f.purchase_key), 0),
            frame
          );

    for (const i of financedIdx) scopeByIndex.set(i, "total_only");
    for (const i of financingAllIdx) scopeByIndex.set(i, "excluded");

    // Per financed expense: divide L_i equally across the n months, preserving face value.
    for (const i of financedIdx) {
      const src = lines[i]!;
      const srcCategoryAnchorId =
        src.statement_line_id > 0
          ? src.statement_line_id
          : src.category_statement_line_id ?? null;
      const mortgageLink = splittableMortgageLinkOf(src);
      if (mortgageLink && !isHomeCurrency(frame)) {
        throw new Error(`financing link ${link.id}: a mortgage payment line on a ${frame.toUpperCase()} facturado (its parts are pesos)`);
      }
      if (mortgageLink) {
        // Mortgage line: split each cuota into carrying (bills) + amortization (offset), so the
        // aggregate's mortgage-split branch recognizes it (same handling as in Total mode). In a
        // partly financed facturado both parts spread their financed share and keep the rest.
        const carryFin =
          financedShare === 1 ? mortgageLink.carrying_clp : Math.round(mortgageLink.carrying_clp * financedShare);
        const amortFin =
          financedShare === 1 ? mortgageLink.amortization_clp : Math.round(mortgageLink.amortization_clp * financedShare);
        const carryRest = mortgageLink.carrying_clp - carryFin;
        const amortRest = mortgageLink.amortization_clp - amortFin;
        if (carryRest + amortRest !== 0) {
          projected.push({
            ...src,
            billing_value: undefined,
            statement_line_id: nextSyntheticId--,
            amount_clp: carryRest + amortRest,
            amount_usd_at_expense:
              src.amount_usd_at_expense == null
                ? null
                : src.amount_usd_at_expense * ((carryRest + amortRest) / src.amount_clp),
            gastos_scope: "split_only",
            category_statement_line_id: srcCategoryAnchorId,
            purchase_key: `${PROJECTION_KEY_PREFIX}-rest:${link.id}:${src.purchase_key}`,
            slice_of_purchase_key: src.purchase_key,
            expense_deposit_links: [
              { ...mortgageLink, payment_clp: carryRest + amortRest, carrying_clp: carryRest, amortization_clp: amortRest },
            ],
          });
        }
        const carrySlices = splitEvenlyInCoins(carryFin, n, frame);
        const amortSlices = splitEvenlyInCoins(amortFin, n, frame);
        months.forEach((m, k) => {
          const payment = carrySlices[k]! + amortSlices[k]!;
          projected.push(
            makeProjectedLine(src, frame, {
              statementLineId: nextSyntheticId--,
              amount: payment,
              month: m,
              billingAccountId: billingCardOf.get(m)!,
              cuotaCurrent: k + 1,
              cuotaTotal: n,
              categorySlug: BILLS_CC_EXPENSE_SLUG,
              categoryUnique: src.category_unique,
              categoryStatementLineId: srcCategoryAnchorId,
              installmentTotal: src.amount_clp,
              merchant: src.merchant,
              merchantKey: src.merchant_key,
              purchaseKey: `${PROJECTION_KEY_PREFIX}:${link.id}:${src.purchase_key}:${m}`,
              sliceOfPurchaseKey: src.purchase_key,
              expenseDepositLinks: [
                {
                  ...mortgageLink,
                  payment_clp: payment,
                  carrying_clp: carrySlices[k]!,
                  amortization_clp: amortSlices[k]!,
                },
              ],
            })
          );
        });
        continue;
      }
      const srcAmount = amt(src);
      const financed = financedShare === 1 ? srcAmount : roundToCurrency(srcAmount * financedShare, frame);
      const rest = roundToCurrency(srcAmount - financed, frame);
      if (rest !== 0) {
        // The part paid outright stays in the purchase's own month, in «Por cuota» mode too.
        const restMoney = isHomeCurrency(frame)
          ? {
              billing_value: undefined,
              amount_clp: rest,
              amount_usd_at_expense:
                src.amount_usd_at_expense == null ? null : src.amount_usd_at_expense * (rest / src.amount_clp),
            }
          : planLineMoney(rest, frame, src.purchase_on ?? src.occurred_on, `financing projection rest of ${src.source}:${src.statement_line_id}`);
        projected.push({
          ...src,
          statement_line_id: nextSyntheticId--,
          ...restMoney,
          gastos_scope: "split_only",
          category_statement_line_id: srcCategoryAnchorId,
          purchase_key: `${PROJECTION_KEY_PREFIX}-rest:${link.id}:${src.purchase_key}`,
          slice_of_purchase_key: src.purchase_key,
        });
      }
      const slices = splitEvenlyInCoins(financed, n, frame);
      months.forEach((m, k) => {
        projected.push(
          makeProjectedLine(src, frame, {
            statementLineId: nextSyntheticId--,
            amount: slices[k]!,
            month: m,
            billingAccountId: billingCardOf.get(m)!,
            cuotaCurrent: k + 1,
            cuotaTotal: n,
            categorySlug: src.category_slug,
            categoryUnique: src.category_unique,
            categoryStatementLineId: srcCategoryAnchorId,
            installmentTotal: srcAmount,
            merchant: src.merchant,
            merchantKey: src.merchant_key,
            purchaseKey: `${PROJECTION_KEY_PREFIX}:${link.id}:${src.purchase_key}:${m}`,
            sliceOfPurchaseKey: src.purchase_key,
          })
        );
      });
    }

    // Financing interest gap as a `bills` line per month.
    if (gap > 0) {
      const gapSlices = splitEvenlyInCoins(gap, n, frame);
      const anchor = lines[financedIdx[0]!]!;
      months.forEach((m, k) => {
        if (gapSlices[k] === 0) return;
        projected.push(
          makeProjectedLine(anchor, frame, {
            statementLineId: nextSyntheticId--,
            amount: gapSlices[k]!,
            month: m,
            billingAccountId: billingCardOf.get(m)!,
            cuotaCurrent: k + 1,
            cuotaTotal: n,
            categorySlug: BILLS_CC_EXPENSE_SLUG,
            categoryUnique: false,
            categoryStatementLineId: null,
            installmentTotal: null,
            merchant: anchor.merchant,
            merchantKey: anchor.merchant_key,
            purchaseKey: `${PROJECTION_KEY_PREFIX}-gap:${link.id}:${m}`,
            sliceOfPurchaseKey: null,
          })
        );
      });
    }
  }

  const out = lines.map((ln, i) => {
    const scope = scopeByIndex.get(i);
    return scope ? { ...ln, gastos_scope: scope } : ln;
  });
  out.push(...projected);
  return out;
}
