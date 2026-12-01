import { monthKeyFromYmd } from "./calendarMonth.js";
import { amountIsPrincipalOrOneCuota, purchaseAmountsMatch } from "./matching/installmentAmount.js";
import { merchantsMatchForCrossDedupe } from "./cards/purchases.js";
import {
  categoryUniqueForExpenseLine,
  loadCcExpenseCategoryMaps,
  normalizeCcExpenseMerchantKey,
  planPurchaseKey,
  registerGenericUniquePurchaseMode,
  resolveCcExpenseCategorySlug,
  resolveCcExpensePurchaseKey,
  stableInstallmentHPurchaseKeyFromLedgerArgs,
} from "./ccExpenseCategories.js";
import { prepaidPlanIds } from "./ccPlanPrepaymentsRead.js";
import { ccCuotaSplitRuleForAccount } from "./ccIssuerForAccount.js";
import {
  isInstallmentContractSummaryMerchant,
  isUnindexedInstallmentResumenLine,
  merchantStemForInstallmentDedupe,
} from "./ccInstallmentLineDedupe.js";
import { dedupeInstallmentPurchaseLedgerRows, planRows, printedCuotasByPlanForAccount, withOwnLines } from "./cards/purchases.js";
import type { FlowCcExpenseLineBeforeNotes } from "./ccExpensePurchaseNotes.js";
import { draftFrameAmount, draftFrameCurrency, moneyOfPlanLine, planLineMoney } from "./cards/planLineMoney.js";
import { planKeyTotalIn } from "./cards/planScale.js";
import { roundToCurrency } from "./displayUnits.js";
import type { FlowCcExpenseLineRowDraft } from "./expenseLineTypes.js";

export type InstallmentPurchaseRow = {
  id: number;
  account_id: number;
  purchase_date: string;
  /** In `currency`, the plan's: its card's frame. */
  total_amount: number;
  currency: string;
  cuotas_totales: number;
  merchant: string | null;
  twin_index: number;
  source: string;
  /** The line the plan was converted from (on its flow): the plan's purchase, by id. */
  own_line_ids?: readonly number[];
  /** The distinct cuotas statements printed for the plan (`printedCuotasByPlanForAccount`). */
  printed_cuotas: readonly number[];
};

function purchaseOnIso(raw: string): string {
  return raw.length >= 10 ? raw.slice(0, 10) : raw;
}

export function installmentPurchaseIdentityKey(
  accountId: number,
  purchaseOn: string,
  cuotasTotal: number,
  merchantKey: string
): string {
  return `${accountId}:${purchaseOn}:${cuotasTotal}:${merchantKey}`;
}

function identityKeyFromLine(ln: FlowCcExpenseLineBeforeNotes): string | null {
  if (!ln.purchase_on || !ln.nro_cuota_total) return null;
  return installmentPurchaseIdentityKey(
    ln.account_id,
    ln.purchase_on,
    ln.nro_cuota_total,
    ln.merchant_key
  );
}

/** A card line's figure in its card's frame as a key states it (`planKeyTotalIn`: whole pesos, a dollar card's cents). */
function frameKeyAmount(ln: FlowCcExpenseLineBeforeNotes): number {
  return planKeyTotalIn(draftFrameAmount(ln), draftFrameCurrency(ln));
}

/**
 * Dedupe key for installment purchase totals that includes the amount, so two genuinely
 * distinct purchases sharing account+date+cuotas+merchant (e.g. two EXPRESS PLAZA L charges on
 * the same day, one converted to a 1.xxx.xxx installment and another to 1.xxx.xxx) are kept as
 * separate totals instead of collapsing into one. The amount-free identityKeyFromLine is still
 * used for matching cuota/purchase lines to totals, where the amount legitimately differs.
 */
function installmentTotalDedupeKey(ln: FlowCcExpenseLineBeforeNotes): string | null {
  const base = identityKeyFromLine(ln);
  if (!base) return null;
  return `${base}:${frameKeyAmount(ln)}`;
}

function loadInstallmentPurchases(accountIds: number[]): InstallmentPurchaseRow[] {
  if (accountIds.length === 0) return [];
  const rows: InstallmentPurchaseRow[] = accountIds.flatMap((a) => {
    const printed = printedCuotasByPlanForAccount(a);
    return withOwnLines(a, planRows([a])).map((pr) => ({ ...pr, printed_cuotas: printed.get(pr.id) ?? [] }));
  });
  return dedupeInstallmentPurchaseLedgerRows(rows);
}

/**
 * How many purchase totals each amount-aware key stands for: one per twin occurrence among the
 * ledger plans behind it (migration 187). Identical purchases made the same day keep a total
 * each; two ledger rows for the SAME occurrence still collapse into one.
 */
function installmentTotalSlotsByKey(
  purchases: readonly InstallmentPurchaseRow[]
): Map<string, number> {
  const twinsByKey = new Map<string, Set<number>>();
  for (const pr of purchases) {
    const key = `${installmentPurchaseIdentityKey(
      pr.account_id,
      purchaseOnIso(pr.purchase_date),
      pr.cuotas_totales,
      normalizeCcExpenseMerchantKey(pr.merchant)
    )}:${planKeyTotalIn(pr.total_amount, pr.currency)}`;
    const twins = twinsByKey.get(key) ?? new Set<number>();
    twins.add(pr.twin_index);
    twinsByKey.set(key, twins);
  }
  return new Map([...twinsByKey].map(([key, twins]) => [key, twins.size]));
}

export function purchaseLineMatchesInstallmentPurchase(
  ln: FlowCcExpenseLineBeforeNotes,
  pr: InstallmentPurchaseRow
): boolean {
  if (ln.account_id !== pr.account_id) return false;
  if (ln.purchase_on !== purchaseOnIso(pr.purchase_date)) return false;
  return merchantsMatchForCrossDedupe(ln.merchant, pr.merchant);
}

/**
 * A plain purchase line (not a contract-summary / resumen line) only represents — or is
 * superseded by — an installment purchase when its amount matches either the full principal
 * or a single cuota (statements sometimes list the first cuota as the "purchase"). Two charges
 * with the same merchant and date but an unrelated amount are different purchases; without this
 * guard the total for one hijacks the sibling's line (matched by merchant+date alone). Summary /
 * resumen lines carry different amounts by design and are matched elsewhere.
 */
function plainPurchaseLineAmountBlocksInstallmentMatch(
  ln: FlowCcExpenseLineBeforeNotes,
  /** The plan's total, in the line's card frame (a plan is in it). */
  installmentTotal: number,
  cuotasTotal: number | null,
  /** The cuotas statements printed for the plan(s) of that total ({@link printedCuotasOfPlansLike}). */
  printedCuotas: readonly number[]
): boolean {
  if (ln.line_role !== "purchase") return false;
  if (isInstallmentContractSummaryMerchant(ln.merchant)) return false;
  if (isUnindexedInstallmentResumenLine(ln)) return false;
  return !amountIsPrincipalOrOneCuota(
    installmentTotal,
    cuotasTotal,
    draftFrameAmount(ln),
    draftFrameCurrency(ln),
    ccCuotaSplitRuleForAccount(ln.account_id),
    printedCuotas
  );
}

/**
 * The cuotas statements printed for the plans a total row or synthetic stands for: the plans of its
 * purchase identity (account, day, count, merchant) and total, in the card's frame.
 */
function printedCuotasOfPlansLike(
  purchases: readonly InstallmentPurchaseRow[],
  target: FlowCcExpenseLineBeforeNotes
): number[] {
  const total = frameKeyAmount(target);
  return purchases
    .filter(
      (pr) =>
        pr.account_id === target.account_id &&
        purchaseOnIso(pr.purchase_date) === target.purchase_on &&
        pr.cuotas_totales === target.nro_cuota_total &&
        planKeyTotalIn(pr.total_amount, pr.currency) === total &&
        merchantsMatchForCrossDedupe(pr.merchant, target.merchant)
    )
    .flatMap((pr) => pr.printed_cuotas);
}

function findMatchingCuotaLine(
  cuotaLines: readonly FlowCcExpenseLineBeforeNotes[],
  pr: InstallmentPurchaseRow
): FlowCcExpenseLineBeforeNotes | undefined {
  const purchaseOn = purchaseOnIso(pr.purchase_date);
  const merchantKey = normalizeCcExpenseMerchantKey(pr.merchant);
  // Prefer the cuota whose ledger total matches this purchase's amount. Two purchases that share
  // account/date/cuotas/merchant but differ by amount (e.g. two same-day EXPRESS PLAZA 3-cuotas buys)
  // are only distinguishable here by `installment_total_clp` — cuota drafts have no purchase_key yet —
  // so this stops one purchase's total line from inheriting the other's category / Único state.
  if (pr.total_amount != null && Number.isFinite(pr.total_amount)) {
    const wantTotal = planKeyTotalIn(pr.total_amount, pr.currency);
    const exact = cuotaLines.find(
      (ln) =>
        ln.line_role === "installment_cuota" &&
        ln.account_id === pr.account_id &&
        ln.purchase_on === purchaseOn &&
        ln.nro_cuota_total === pr.cuotas_totales &&
        ln.merchant_key === merchantKey &&
        ln.installment_total_clp != null &&
        planKeyTotalIn(ln.installment_total_clp, pr.currency) === wantTotal
    );
    if (exact) return exact;
  }
  return (
    cuotaLines.find(
      (ln) =>
        ln.line_role === "installment_cuota" &&
        ln.account_id === pr.account_id &&
        ln.purchase_on === purchaseOn &&
        ln.nro_cuota_total === pr.cuotas_totales &&
        ln.merchant_key === merchantKey
    ) ??
    cuotaLines.find(
      (ln) =>
        ln.line_role === "installment_cuota" &&
        ln.account_id === pr.account_id &&
        ln.purchase_on === purchaseOn &&
        ln.nro_cuota_total === pr.cuotas_totales
    )
  );
}

/**
 * A cuota group is keyed by account+purchase_on+cuotas_total+merchant (amount-free). When no
 * `cc_installment_purchases` row backs the group, we reconstruct the purchase total by summing
 * its cuotas — which is only valid if the group is a single purchase. Two distinct installments
 * that share that key but have different cuota amounts (e.g. two EXPRESS PLAZA L charges on the
 * same day billed as 3 cuotas of 4xx.xxx and 3 of 4xx.xxx) would be silently summed into one
 * wrong total. Detect that (same cuota index appearing with conflicting amounts) and fail fast.
 *
 * This is an unlikely edge: manual conversions always create a purchase row (keyed per id/amount),
 * so it can only arise from PDF-only installments. Potential fix when it does: key cuota groups by
 * an amount bucket, or carry `cc_installment_purchases.id` onto cuota lines and build one synthetic
 * total per distinct purchase instead of per merchant/date/cuotas group.
 */
function assertSingleInstallmentInCuotaGroup(group: readonly FlowCcExpenseLineBeforeNotes[]): void {
  const amountsByCuota = new Map<number, number[]>();
  for (const ln of group) {
    const idx = ln.nro_cuota_current;
    if (idx == null || idx <= 0) continue;
    const list = amountsByCuota.get(idx) ?? [];
    list.push(draftFrameAmount(ln));
    amountsByCuota.set(idx, list);
  }
  const frame = group.length > 0 ? draftFrameCurrency(group[0]!) : null;
  for (const [idx, amounts] of amountsByCuota) {
    for (let i = 1; i < amounts.length; i++) {
      if (!purchaseAmountsMatch(amounts[0]!, amounts[i]!, frame!)) {
        const first = group[0];
        throw new Error(
          `Ambiguous installment cuota group for account ${first?.account_id} ` +
            `${first?.purchase_on} (${first?.merchant_key}): cuota ${idx} has conflicting amounts ` +
            `${amounts.join(", ")}. Multiple installment purchases share the same ` +
            `merchant/date/cuotas key with no purchase row to disambiguate — cannot reconstruct ` +
            `per-purchase totals. See assertSingleInstallmentInCuotaGroup for the fix.`
        );
      }
    }
  }
}

/** A cuota group's purchase total, in its card's frame (the cuotas' frame figures). */
function estimateInstallmentTotalFromCuotas(group: readonly FlowCcExpenseLineBeforeNotes[]): number {
  const first = group[0]!;
  const n = first.nro_cuota_total ?? group.length;
  if (n <= 0) return 0;
  const frame = draftFrameCurrency(first);
  const distinctCuotas = new Set(
    group.map((ln) => ln.nro_cuota_current).filter((c): c is number => c != null && c > 0)
  );
  if (distinctCuotas.size >= n) {
    return roundToCurrency(group.reduce((s, ln) => s + draftFrameAmount(ln), 0), frame);
  }
  const cuota1 = group.find((ln) => ln.nro_cuota_current === 1);
  const perCuota = cuota1 != null ? draftFrameAmount(cuota1) : Math.max(...group.map(draftFrameAmount));
  return roundToCurrency(perCuota * n, frame);
}

function syntheticPurchaseKey(
  accountId: number,
  purchaseOn: string,
  cuotasTotal: number,
  merchantKey: string
): string {
  return `installment-synth:${accountId}:${purchaseOn}:${cuotasTotal}:${merchantKey}`;
}

function resolveCategoryStatementLineId(
  cuotaLines: readonly FlowCcExpenseLineBeforeNotes[],
  opts: {
    accountId: number;
    purchaseOn: string;
    cuotasTotales: number;
    merchantKey: string;
    merchant: string | null;
    matchCuota?: FlowCcExpenseLineBeforeNotes;
  }
): number | null {
  if (opts.matchCuota && opts.matchCuota.statement_line_id > 0) {
    return opts.matchCuota.statement_line_id;
  }
  const sibling = cuotaLines.find(
    (ln) =>
      ln.statement_line_id > 0 &&
      ln.line_role === "installment_cuota" &&
      ln.account_id === opts.accountId &&
      ln.purchase_on === opts.purchaseOn &&
      ln.nro_cuota_total === opts.cuotasTotales &&
      (ln.merchant_key === opts.merchantKey ||
        merchantsMatchForCrossDedupe(ln.merchant, opts.merchant))
  );
  return sibling?.statement_line_id ?? null;
}

/** A plan's «Total» row, worth `amount` of `currency` (the plan's: the card's frame, `planLineMoney`). */
function buildSyntheticRow(opts: {
  statementLineId: number;
  accountId: number;
  purchaseOn: string;
  purchaseMonth: string;
  amount: number;
  currency: string;
  merchant: string | null;
  merchantKey: string;
  cuotasTotales: number;
  categorySlug: string;
  categoryUnique: boolean;
  categoryStatementLineId: number | null;
  planPurchaseKey?: string;
}): FlowCcExpenseLineBeforeNotes {
  return {
    ...(opts.planPurchaseKey ? { plan_purchase_key: opts.planPurchaseKey } : {}),
    source: "cc",
    statement_line_id: opts.statementLineId,
    account_id: opts.accountId,
    expense_month: opts.purchaseMonth,
    billing_month: opts.purchaseMonth,
    purchase_month: opts.purchaseMonth,
    occurred_on: opts.purchaseOn,
    purchase_on: opts.purchaseOn,
    statement_date: "",
    ...planLineMoney(opts.amount, opts.currency, opts.purchaseOn, `plan total ${opts.statementLineId}`),
    merchant: opts.merchant,
    merchant_key: opts.merchantKey,
    category_slug: opts.categorySlug,
    category_unique: opts.categoryUnique,
    installment_flag: 1,
    installment_total_clp: roundToCurrency(opts.amount, opts.currency),
    nro_cuota_current: null,
    nro_cuota_total: opts.cuotasTotales,
    line_role: "installment_purchase_total",
    category_statement_line_id: opts.categoryStatementLineId,
    origin_card_last4: null,
    primary_card_last4: null,
  };
}

function representativeScore(
  ln: FlowCcExpenseLineBeforeNotes,
  synth: FlowCcExpenseLineBeforeNotes,
  synthPrintedCuotas: readonly number[]
): number {
  if (ln.statement_line_id <= 0) return 0;
  if (ln.line_role === "installment_purchase_total") return 0;
  if (ln.account_id !== synth.account_id) return 0;
  if (ln.purchase_month !== synth.purchase_month) return 0;
  if (ln.purchase_on !== synth.purchase_on) return 0;
  if (!merchantsMatchForCrossDedupe(ln.merchant, synth.merchant)) return 0;

  if (ln.line_role === "installment_cuota") {
    if (ln.nro_cuota_current === 0) return 70;
    if (isUnindexedInstallmentResumenLine(ln)) return 80;
    return 0;
  }

  if (ln.line_role !== "purchase") return 0;
  if (isInstallmentContractSummaryMerchant(ln.merchant)) return 100;
  if (isUnindexedInstallmentResumenLine(ln)) return 80;
  if (purchaseAmountsMatch(draftFrameAmount(ln), draftFrameAmount(synth), draftFrameCurrency(ln))) return 60;
  // Promote a first-cuota-amount purchase line, but never an unrelated same-merchant/same-day
  // sibling whose amount matches neither the principal nor a cuota (that is a different purchase).
  if (!plainPurchaseLineAmountBlocksInstallmentMatch(ln, draftFrameAmount(synth), synth.nro_cuota_total, synthPrintedCuotas)) {
    return 40;
  }
  return 0;
}

function findRepresentativeLineIndex(
  lines: readonly FlowCcExpenseLineBeforeNotes[],
  synth: FlowCcExpenseLineBeforeNotes,
  purchases: readonly InstallmentPurchaseRow[]
): number {
  const synthPrintedCuotas = printedCuotasOfPlansLike(purchases, synth);
  let bestIdx = -1;
  let bestScore = 0;
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i]!;
    if (ln.line_role === "installment_cuota" && (ln.nro_cuota_current ?? 0) > 0) {
      continue;
    }
    const score = representativeScore(ln, synth, synthPrintedCuotas);
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  return bestIdx;
}

/**
 * A line converted to cuotas as its plan's «Total» row: the line's own facts (id, bank text, day,
 * statement, origin), the plan's role, count, total, money (`moneyOfPlanLine`) and key
 * (`plan_purchase_key`), so everything written from the row lands on the plan's flow.
 */
function convertedLineAsPlanTotal(
  line: FlowCcExpenseLineRowDraft,
  plan: FlowCcExpenseLineRowDraft
): FlowCcExpenseLineRowDraft {
  return {
    ...line,
    line_role: "installment_purchase_total",
    installment_flag: 1,
    installment_total_clp: draftFrameAmount(plan),
    nro_cuota_current: null,
    nro_cuota_total: plan.nro_cuota_total,
    // The plan's total, from the plan tables: the line's own frame figure no longer applies.
    ...moneyOfPlanLine(plan),
    category_slug: plan.category_slug,
    category_unique: plan.category_unique,
    category_statement_line_id: null,
    ...(plan.plan_purchase_key ? { plan_purchase_key: plan.plan_purchase_key } : {}),
  };
}

export function promoteLineToInstallmentPurchaseTotal(
  ln: FlowCcExpenseLineBeforeNotes,
  synth: FlowCcExpenseLineBeforeNotes
): FlowCcExpenseLineBeforeNotes {
  const stem = merchantStemForInstallmentDedupe(ln.merchant);
  const merchant = stem || synth.merchant || ln.merchant;
  return {
    ...ln,
    line_role: "installment_purchase_total",
    installment_flag: 1,
    installment_total_clp: draftFrameAmount(synth),
    nro_cuota_current: null,
    nro_cuota_total: synth.nro_cuota_total,
    ...moneyOfPlanLine(synth),
    merchant,
    merchant_key: synth.merchant_key || ln.merchant_key,
    category_slug: synth.category_slug || ln.category_slug,
    category_unique: ln.category_unique || synth.category_unique,
    category_statement_line_id:
      synth.category_statement_line_id ?? ln.category_statement_line_id ?? null,
  };
}

function inferInstallmentPurchaseKey(
  ln: FlowCcExpenseLineBeforeNotes,
  purchases: readonly InstallmentPurchaseRow[]
): string | null {
  for (const pr of purchases) {
    if (!purchaseLineMatchesInstallmentPurchase(ln, pr)) continue;
    if (plainPurchaseLineAmountBlocksInstallmentMatch(ln, pr.total_amount, pr.cuotas_totales, pr.printed_cuotas)) {
      continue;
    }
    return installmentPurchaseIdentityKey(
      pr.account_id,
      purchaseOnIso(pr.purchase_date),
      pr.cuotas_totales,
      normalizeCcExpenseMerchantKey(pr.merchant)
    );
  }
  return identityKeyFromLine(ln);
}

function purchaseLineSupersededByExistingTotal(
  ln: FlowCcExpenseLineBeforeNotes,
  totals: readonly FlowCcExpenseLineBeforeNotes[],
  purchases: readonly InstallmentPurchaseRow[]
): boolean {
  if (ln.line_role !== "purchase") return false;
  for (const total of totals) {
    if (total.line_role !== "installment_purchase_total") continue;
    if (ln.account_id !== total.account_id) continue;
    if (ln.purchase_on !== total.purchase_on) continue;
    if (!merchantsMatchForCrossDedupe(ln.merchant, total.merchant)) continue;
    if (
      plainPurchaseLineAmountBlocksInstallmentMatch(
        ln,
        draftFrameAmount(total),
        total.nro_cuota_total,
        printedCuotasOfPlansLike(purchases, total)
      )
    ) {
      continue;
    }
    return true;
  }
  return false;
}

function shouldDropPurchaseLineForInstallmentTotal(
  ln: FlowCcExpenseLineBeforeNotes,
  totalKeys: ReadonlySet<string>,
  purchases: readonly InstallmentPurchaseRow[],
  totals: readonly FlowCcExpenseLineBeforeNotes[]
): boolean {
  if (purchaseLineSupersededByExistingTotal(ln, totals, purchases)) return true;
  if (ln.line_role !== "purchase") return false;
  const key = inferInstallmentPurchaseKey(ln, purchases);
  if (key && totalKeys.has(key)) return true;
  if (isInstallmentContractSummaryMerchant(ln.merchant)) {
    for (const pr of purchases) {
      if (purchaseLineMatchesInstallmentPurchase(ln, pr)) return true;
    }
  }
  return false;
}

function collectInstallmentTotalKeys(lines: readonly FlowCcExpenseLineBeforeNotes[]): Set<string> {
  const keys = new Set<string>();
  for (const ln of lines) {
    if (ln.line_role !== "installment_purchase_total") continue;
    const key = identityKeyFromLine(ln);
    if (key) keys.add(key);
  }
  return keys;
}

/** One synthetic row per installment purchase for the Compras table / total mode. */
export function buildInstallmentPurchaseTotalLines(
  accountIds: number[],
  cuotaLines: readonly FlowCcExpenseLineRowDraft[],
  maps: ReturnType<typeof loadCcExpenseCategoryMaps>
): FlowCcExpenseLineBeforeNotes[] {
  const purchases = loadInstallmentPurchases(accountIds);
  const { lineOverrides, merchantRules, uniquePurchases, uniquePurchaseModeKeys } = maps;
  const synthetics: FlowCcExpenseLineBeforeNotes[] = [];
  // A plan the bank paid off has no cuota line to carry its key: its category was assigned under
  // the with-total key (`ccPlanCategoryTarget`), which the synthetic key never reaches.
  const prepaid = new Set(accountIds.flatMap((a) => [...prepaidPlanIds(a)]));

  for (const pr of purchases) {
    const purchaseOn = purchaseOnIso(pr.purchase_date);
    const purchaseMonth = monthKeyFromYmd(purchaseOn);
    const merchantKey = normalizeCcExpenseMerchantKey(pr.merchant);
    // A plan not from a statement is keyed by its id, and a statement's second or later identical
    // purchase by its twin occurrence: a cuota line found by the plan's facts may be another's.
    const ownKey = pr.source === "manual" || pr.twin_index > 0 ? planPurchaseKey(pr.account_id, pr) : null;
    const matchCuota = ownKey ? undefined : findMatchingCuotaLine(cuotaLines, pr);
    const merchant = pr.merchant ?? matchCuota?.merchant ?? null;
    const purchaseKey = ownKey
      ? ownKey
      : matchCuota
      ? resolveCcExpensePurchaseKey(matchCuota.statement_line_id)
      : (prepaid.has(pr.id)
          ? stableInstallmentHPurchaseKeyFromLedgerArgs({
              accountId: pr.account_id,
              purchaseDateIso: purchaseOn,
              cuotasTotales: pr.cuotas_totales,
              totalAmount: pr.total_amount,
              totalCurrency: pr.currency,
              merchant: pr.merchant,
            })
          : null) ?? syntheticPurchaseKey(pr.account_id, purchaseOn, pr.cuotas_totales, merchantKey);

    if (!matchCuota) {
      registerGenericUniquePurchaseMode(
        pr.account_id,
        purchaseKey,
        merchantKey,
        uniquePurchaseModeKeys,
        { statementLineId: -pr.id }
      );
    }

    const categorySlug =
      matchCuota?.category_slug ??
      resolveCcExpenseCategorySlug({
        statementLineId: matchCuota?.statement_line_id ?? -pr.id,
        accountId: pr.account_id,
        merchantKey,
        purchaseKey,
        lineOverrides,
        merchantRules,
        uniquePurchases,
        uniquePurchaseModeKeys,
      });

    const categoryUnique =
      matchCuota?.category_unique ??
      categoryUniqueForExpenseLine(
        pr.account_id,
        purchaseKey,
        merchantKey,
        uniquePurchases,
        uniquePurchaseModeKeys
      );

    const categoryStatementLineId = ownKey ? null : resolveCategoryStatementLineId(cuotaLines, {
      accountId: pr.account_id,
      purchaseOn,
      cuotasTotales: pr.cuotas_totales,
      merchantKey,
      merchant,
      matchCuota,
    });

    synthetics.push(
      buildSyntheticRow({
        statementLineId: -pr.id,
        accountId: pr.account_id,
        purchaseOn,
        purchaseMonth,
        amount: pr.total_amount,
        currency: pr.currency,
        merchant,
        merchantKey,
        cuotasTotales: pr.cuotas_totales,
        categorySlug,
        categoryUnique,
        categoryStatementLineId,
        planPurchaseKey: ownKey ?? undefined,
      })
    );
  }

  const groups = new Map<string, FlowCcExpenseLineBeforeNotes[]>();
  for (const ln of cuotaLines) {
    if (ln.line_role !== "installment_cuota") continue;
    if (!ln.purchase_on || !ln.nro_cuota_total) continue;
    const key = `${ln.account_id}:${ln.purchase_on}:${ln.nro_cuota_total}:${ln.merchant_key}`;
    const list = groups.get(key) ?? [];
    list.push(ln);
    groups.set(key, list);
  }

  let fallbackId = -1_000_000;
  for (const [, group] of groups) {
    const first = group[0]!;
    const purchaseOn = first.purchase_on!;
    const purchaseMonth = monthKeyFromYmd(purchaseOn);
    const already = synthetics.some(
      (s) =>
        s.account_id === first.account_id &&
        s.purchase_on === purchaseOn &&
        s.nro_cuota_total === first.nro_cuota_total &&
        merchantsMatchForCrossDedupe(s.merchant, first.merchant)
    );
    if (already) continue;

    assertSingleInstallmentInCuotaGroup(group);
    const amount = estimateInstallmentTotalFromCuotas(group);
    if (amount <= 0) continue;

    synthetics.push(
      buildSyntheticRow({
        statementLineId: fallbackId--,
        accountId: first.account_id,
        purchaseOn,
        purchaseMonth,
        amount,
        currency: draftFrameCurrency(first),
        merchant: first.merchant,
        merchantKey: first.merchant_key,
        cuotasTotales: first.nro_cuota_total ?? group.length,
        categorySlug: first.category_slug,
        categoryUnique: first.category_unique,
        categoryStatementLineId: first.statement_line_id > 0 ? first.statement_line_id : null,
      })
    );
  }

  return synthetics;
}

/**
 * Promote purchase-month statement rows to installment totals when they already
 * represent the purchase; append synthetics only when no statement row exists.
 */
/** Sort order for competing totals of one key: statement row, then non-summary, then newest line. */
function compareInstallmentTotalPreference(
  a: FlowCcExpenseLineBeforeNotes,
  b: FlowCcExpenseLineBeforeNotes
): number {
  const aStatement = a.statement_line_id > 0;
  const bStatement = b.statement_line_id > 0;
  if (aStatement !== bStatement) return aStatement ? -1 : 1;
  const aSummary = isInstallmentContractSummaryMerchant(a.merchant);
  const bSummary = isInstallmentContractSummaryMerchant(b.merchant);
  if (aSummary !== bSummary) return aSummary ? 1 : -1;
  return b.statement_line_id - a.statement_line_id;
}

function dropInstallmentResumenCuotasSupersededByTotals(
  lines: readonly FlowCcExpenseLineBeforeNotes[]
): FlowCcExpenseLineBeforeNotes[] {
  const totalKeys = collectInstallmentTotalKeys(lines);
  if (totalKeys.size === 0) return [...lines];

  return lines.filter((ln) => {
    if (ln.line_role !== "installment_cuota") return true;
    if ((ln.nro_cuota_current ?? 0) > 0) return true;
    const key = identityKeyFromLine(ln);
    if (key && totalKeys.has(key)) return false;
    if (isInstallmentContractSummaryMerchant(ln.merchant)) return false;
    if (isUnindexedInstallmentResumenLine(ln)) return false;
    return true;
  });
}

function dedupeInstallmentPurchaseTotalLines(
  lines: FlowCcExpenseLineBeforeNotes[],
  slotsByKey: ReadonlyMap<string, number>
): FlowCcExpenseLineBeforeNotes[] {
  const totalsByKey = new Map<string, FlowCcExpenseLineBeforeNotes[]>();
  const out: FlowCcExpenseLineBeforeNotes[] = [];
  for (const ln of lines) {
    if (ln.line_role !== "installment_purchase_total") {
      out.push(ln);
      continue;
    }
    const key =
      installmentTotalDedupeKey(ln) ??
      `${installmentPurchaseIdentityKey(
        ln.account_id,
        ln.purchase_on ?? "",
        ln.nro_cuota_total ?? 0,
        ln.merchant_key
      )}:${frameKeyAmount(ln)}`;
    const list = totalsByKey.get(key) ?? [];
    list.push(ln);
    totalsByKey.set(key, list);
  }
  const kept: FlowCcExpenseLineBeforeNotes[] = [];
  for (const [key, list] of totalsByKey) {
    const slots = slotsByKey.get(key) ?? 1;
    kept.push(...[...list].sort(compareInstallmentTotalPreference).slice(0, slots));
  }
  return [...out, ...kept];
}

export function mergeInstallmentPurchaseTotalsIntoLines(
  lines: FlowCcExpenseLineRowDraft[],
  accountIds: number[],
  maps: ReturnType<typeof loadCcExpenseCategoryMaps>
): FlowCcExpenseLineRowDraft[] {
  const allPurchases = loadInstallmentPurchases(accountIds);
  // A plan converted from a line knows its purchase by id (the line on its flow): its «Total» row is
  // its own, it never stands in another line's place, and no line goes for it by its facts — an
  // identical purchase beside it is another purchase. The facts below match the other plans only.
  const converted = allPurchases.filter((p) => (p.own_line_ids?.length ?? 0) > 0);
  const convertedSynthIds = new Set(converted.map((p) => -p.id));
  const ownLineIds = new Set(converted.flatMap((p) => p.own_line_ids!));
  const purchases = allPurchases.filter((p) => !convertedSynthIds.has(-p.id));
  const allSynthetics = buildInstallmentPurchaseTotalLines(accountIds, lines, maps);
  // A plan not from a statement shows as its own line (the card line is the movement, the plan the
  // data behind it): the line, promoted to the plan's «Total» row with the plan's key and count. A
  // plan whose line the build left out (a statement took the plan over) keeps its own row.
  const ownLineOf = new Map(converted.map((p) => [-p.id, Math.min(...p.own_line_ids!)]));
  const lineDrafts = new Map(lines.filter((ln) => ln.source === "cc").map((ln) => [ln.statement_line_id, ln]));
  const convertedTotals = allSynthetics
    .filter((s) => convertedSynthIds.has(s.statement_line_id))
    .map((synth) => {
      const line = lineDrafts.get(ownLineOf.get(synth.statement_line_id)!);
      return line ? convertedLineAsPlanTotal(line, synth) : synth;
    });
  const synthetics = allSynthetics.filter((s) => !convertedSynthIds.has(s.statement_line_id));
  const result = lines.filter((ln) => ln.source !== "cc" || !ownLineIds.has(ln.statement_line_id));
  const pendingSynths: FlowCcExpenseLineRowDraft[] = [];
  const slotsByKey = installmentTotalSlotsByKey(purchases);
  const satisfiedByKey = new Map<string, number>();

  for (const synth of synthetics) {
    // Amount-aware key so two distinct same-merchant/same-day/same-cuotas purchases each keep
    // their own total instead of the second being skipped as already satisfied; a key holds one
    // total per twin plan behind it.
    const synthKey = installmentTotalDedupeKey(synth);
    if (synthKey && (satisfiedByKey.get(synthKey) ?? 0) >= (slotsByKey.get(synthKey) ?? 1)) {
      continue;
    }

    const repIdx = findRepresentativeLineIndex(result, synth, purchases);
    if (repIdx >= 0) {
      result[repIdx] = promoteLineToInstallmentPurchaseTotal(result[repIdx]!, synth);
    } else {
      pendingSynths.push(synth);
    }
    if (synthKey) satisfiedByKey.set(synthKey, (satisfiedByKey.get(synthKey) ?? 0) + 1);
  }

  const totalKeys = collectInstallmentTotalKeys(result);
  for (const synth of pendingSynths) {
    const key = identityKeyFromLine(synth);
    if (key) totalKeys.add(key);
  }

  const totalLines = result.filter((ln) => ln.line_role === "installment_purchase_total");
  const filtered = result.filter(
    (ln) => !shouldDropPurchaseLineForInstallmentTotal(ln, totalKeys, purchases, totalLines)
  );
  const merged = dedupeInstallmentPurchaseTotalLines([...filtered, ...pendingSynths], slotsByKey);
  // A converted plan's total stands for its purchase too: the statement's 00/N or contract-summary
  // row of it goes like any other plan's.
  return dropInstallmentResumenCuotasSupersededByTotals([...merged, ...convertedTotals]);
}
