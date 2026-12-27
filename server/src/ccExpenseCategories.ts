import { minorAmountSql } from "./moneySql.js";
import { FLOW_CATEGORIES_SQL, getFlowCategory, putFlowCategory } from "./flows/flowCategories.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import { oneShotCardLineExpenseKey } from "./cards/oneShotLineKey.js";
import { InputError } from "./inputError.js";
import { db, dbInTransaction } from "./db.js";
import { dbStateMemo } from "./dbStateMemo.js";
import {
  generalRuleCategory,
  loadExpenseCategoryRules,
  type ExpenseCategoryRules,
} from "./expenseCategoryRules.js";
import { cancelledInstallmentPurchaseIdsForAccount } from "./ccInstallmentLedgerDb.js";
import { isAdditionalCardExpenseLine } from "./ccAdditionalCardLine.js";
import { listCreditCardMasterAccountIds } from "./creditCardTree.js";
import { isExactGenericUniqueMerchantKey } from "./expenseGenericUniqueMerchants.js";
import { parseDdMmYyToIso, normalizeMerchantText, isCcTraspasoDeudaMerchant } from "nw-tracker-contracts";
import {
  buildExpenseKey,
  expenseKeyKind,
  isInstallmentContractKind,
  parseExpenseKey,
  type ExpenseKey,
} from "./expenseKeys.js";
import { printedCuotaFitsPlan } from "./cards/cuotaSplit.js";
import { ccCuotaSplitRuleForAccount } from "./ccIssuerForAccount.js";
import { identityPlanTotalForCuotaLine, identityPlanTotals } from "./cards/planIdentityTotals.js";
import { sameCoin } from "./matching/money.js";
import { planKeyTotalIn } from "./cards/planScale.js";
import { planRows } from "./cards/purchases.js";
import { currencyMinorDigits } from "./displayUnits.js";

export const UNCLASSIFIED_CC_EXPENSE_SLUG = "unclassified";
/** Where a charge a document shows is a subscription's lands when nothing else categorizes it. */
export const SUBSCRIPTIONS_CC_EXPENSE_SLUG = "subscriptions";

/** Excluded from gasto del mes, acumulado, chart stacks, and page total. */
export const NO_CUENTA_CC_EXPENSE_SLUG = "no_cuenta";

/** An additional cardholder's charges: counted in gastos, netted by his refunds (migration 217). */
export const ADDITIONAL_CARD_CC_EXPENSE_SLUG = "additional_card";

/** Internal transfers to investments — same exclusion bucket as no_cuenta. */
export const DEPOSITS_CC_EXPENSE_SLUG = "deposits";

/** Mortgage principal on real-estate deposit matches — chart stack only, excluded from gastos total. */
export const REAL_ESTATE_AMORTIZATION_CC_EXPENSE_SLUG = "real_estate_amortization";

/** Carrying cost bucket for linked mortgage payments (interest + insurance). */
export const BILLS_CC_EXPENSE_SLUG = "bills";

/** Corriente ↔ vista and other checking cash auto-matches — excluded from gastos totals. */
export const CHECKING_INTERNAL_TRANSFER_CC_EXPENSE_SLUG = "checking_internal_transfer";

export const CC_EXPENSE_TOTALS_EXCLUDED_SLUGS = new Set([
  NO_CUENTA_CC_EXPENSE_SLUG,
  DEPOSITS_CC_EXPENSE_SLUG,
  REAL_ESTATE_AMORTIZATION_CC_EXPENSE_SLUG,
  CHECKING_INTERNAL_TRANSFER_CC_EXPENSE_SLUG,
]);

export function isCcExpenseTotalsExcludedSlug(categorySlug: string): boolean {
  return CC_EXPENSE_TOTALS_EXCLUDED_SLUGS.has(categorySlug);
}

/** Installment schedule row with cuota index 0 (contract summary, not a billed cuota). */
export function isInstallmentCuotaZeroLine(line: {
  installment_flag: number;
  nro_cuota_current: number | null;
}): boolean {
  return line.installment_flag === 1 && line.nro_cuota_current === 0;
}

/** Positive charges counted in gasto del mes, chart stacks, and page total. */
export function countsTowardCcExpenseGastosMes(
  categorySlug: string,
  line: { installment_flag: number; nro_cuota_current: number | null }
): boolean {
  if (isCcExpenseTotalsExcludedSlug(categorySlug)) return false;
  if (isInstallmentCuotaZeroLine(line)) return false;
  return true;
}

export type CcExpenseCategoryRow = {
  id: number;
  slug: string;
  label: string;
  label_i18n_key: string | null;
  sort_order: number;
  chart_color: string;
  /** The parent category's slug for a subcategory (one level deep); null for a top-level category. */
  parent_slug: string | null;
};

const CATEGORY_COLUMNS_SQL = `c.id, c.slug, c.label, c.label_i18n_key, c.sort_order, c.chart_color, p.slug AS parent_slug,
       p.parent_id AS parent_parent_id`;

function categoryRow(r: CcExpenseCategoryRow & { parent_parent_id: number | null }): CcExpenseCategoryRow {
  if (r.parent_parent_id != null) {
    throw new Error(`expense category ${r.slug}: its parent ${r.parent_slug} is itself a subcategory (one level only)`);
  }
  const { parent_parent_id: _ignored, ...row } = r;
  return row;
}

export function normalizeCcExpenseMerchantKey(merchant: string | null | undefined): string {
  return normalizeMerchantText(merchant);
}

/** Words in Santander transfer templates — not treated as a payee name. */
const GENERIC_TRANSFER_BOILERPLATE = new Set([
  "A",
  "AL",
  "BANCO",
  "BANCOS",
  "BCO",
  "DE",
  "E",
  "EL",
  "EN",
  "INTERNET",
  "LA",
  "LAS",
  "LOS",
  "MISMO",
  "O",
  "OTRO",
  "OTROS",
  "TERCERO",
  "TERCEROS",
  "TRANSF",
  "TRANSFERENCIA",
  "Y",
  "3O",
  "3RO",
]);

function matchesKnownGenericTransferTemplate(key: string): boolean {
  return (
    /^TRANSF\.?\s+INTERNET\s+A\s+OTRO\s+BANCOS?$/.test(key) ||
    /^TRANSF\.?\s*INTERNET\s+A\s+3O?\s+MISMO\s+BCO$/.test(key) ||
    /^TRANSFERENCIA\s+INTERNET\s+A\s+OTRO\s+BANCOS?$/.test(key) ||
    /^TRANSFERENCIA\s+A\s+3RO?\s+MISMO\s+BANCO$/.test(key) ||
    /^TRANSFERENCIA\s+INTERNET\s+A\s+3RO?\s+MISMO\s+BANCO$/.test(key) ||
    /CARGO\s+MERCADO\s+CAPITALES/.test(key)
  );
}

/** Generic bank transfer or other template merchants — used for Único backfill only. */
export function isGenericTransferMerchantKey(merchantKey: string): boolean {
  const key = merchantKey.trim();
  if (!key) return false;
  if (isCcTraspasoDeudaMerchant(key)) return true;
  if (isExactGenericUniqueMerchantKey(key)) return true;
  if (/^(TRANSFERENCIA|TRANSF)$/.test(key)) return true;
  if (matchesKnownGenericTransferTemplate(key)) return true;

  const m = key.match(/^(TRANSFERENCIA|TRANSF)\.?\s+(.+)$/);
  if (!m) return false;
  const tail = m[2]!.trim();
  if (!tail) return true;
  if (/\d{3,}/.test(tail)) return false;

  for (const raw of tail.split(/\s+/)) {
    const token = raw.replace(/[^A-ZÁÉÍÓÚÑ0-9]/gi, "").toUpperCase();
    if (!token || token.length < 3) continue;
    if (GENERIC_TRANSFER_BOILERPLATE.has(token)) continue;
    return false;
  }
  return true;
}

/** Mix hex toward black (e.g. 0.22 ≈ `color-mix(in srgb, color 78%, black)`). */
export function darkenHexColor(hex: string, mixTowardBlack = 0.22): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return hex;
  const h = m[1]!;
  const r0 = parseInt(h.slice(0, 2), 16);
  const g0 = parseInt(h.slice(2, 4), 16);
  const b0 = parseInt(h.slice(4, 6), 16);
  const k = 1 - Math.min(1, Math.max(0, mixTowardBlack));
  const r = Math.round(r0 * k);
  const g = Math.round(g0 * k);
  const b = Math.round(b0 * k);
  return `#${[r, g, b].map((n) => n.toString(16).padStart(2, "0")).join("")}`;
}

function enrichCcExpenseCategoryChartColors(
  rows: readonly CcExpenseCategoryRow[]
): CcExpenseCategoryRow[] {
  const bills = rows.find((r) => r.slug === BILLS_CC_EXPENSE_SLUG);
  if (!bills) return [...rows];
  const amortColor = darkenHexColor(bills.chart_color);
  return rows.map((r) =>
    r.slug === REAL_ESTATE_AMORTIZATION_CC_EXPENSE_SLUG
      ? { ...r, chart_color: amortColor }
      : r
  );
}

export function listCcExpenseCategories(): CcExpenseCategoryRow[] {
  const rows = db
    .prepare(
      `SELECT ${CATEGORY_COLUMNS_SQL}
       FROM cc_expense_categories c LEFT JOIN cc_expense_categories p ON p.id = c.parent_id
       ORDER BY c.sort_order, c.id`
    )
    .all() as (CcExpenseCategoryRow & { parent_parent_id: number | null })[];
  return enrichCcExpenseCategoryChartColors(rows.map(categoryRow));
}

export function getCcExpenseCategoryBySlug(slug: string): CcExpenseCategoryRow | null {
  const row = db
    .prepare(
      `SELECT ${CATEGORY_COLUMNS_SQL}
       FROM cc_expense_categories c LEFT JOIN cc_expense_categories p ON p.id = c.parent_id WHERE c.slug = ?`
    )
    .get(slug) as (CcExpenseCategoryRow & { parent_parent_id: number | null }) | undefined;
  return row ? categoryRow(row) : null;
}

export function loadCcExpenseCategoryMaps(accountIds: readonly number[]): {
  lineOverrides: Map<number, string>;
  /** The global category rules (`expenseCategoryRules.ts`): the general rule decides here. */
  merchantRules: ExpenseCategoryRules;
  /** `account_id|purchase_key` → category slug (assigned Único only). */
  uniquePurchases: Map<string, string>;
  /** Único with no category — blocks merchant rules for this purchase. */
  uniquePurchaseModeKeys: Set<string>;
} {
  const lineOverrides = new Map<number, string>();
  const merchantRules = loadExpenseCategoryRules();
  const uniquePurchases = new Map<string, string>();
  const uniquePurchaseModeKeys = new Set<string>();

  if (accountIds.length === 0) {
    return { lineOverrides, merchantRules, uniquePurchases, uniquePurchaseModeKeys };
  }

  const ph = accountIds.map(() => "?").join(",");
  const lineRows = db
    .prepare(
      `SELECT lc.statement_line_id, c.slug
       FROM cc_expense_line_categories lc
       JOIN cc_expense_categories c ON c.id = lc.category_id
       JOIN cc_statement_lines l ON l.id = lc.statement_line_id
       JOIN cc_statements s ON s.id = l.statement_id
       WHERE s.account_id IN (${ph})`
    )
    .all(...accountIds) as { statement_line_id: number; slug: string }[];

  for (const r of lineRows) {
    lineOverrides.set(r.statement_line_id, r.slug);
  }

  const uniqueRows = db
    .prepare(
      `SELECT up.account_id, up.purchase_key, c.slug
       FROM ${FLOW_CATEGORIES_SQL} up
       LEFT JOIN cc_expense_categories c ON c.id = up.category_id
       WHERE up.account_id IN (${ph})`
    )
    .all(...accountIds) as {
    account_id: number;
    purchase_key: string;
    slug: string | null;
  }[];

  for (const r of uniqueRows) {
    const mapKey = `${r.account_id}|${r.purchase_key}`;
    if (r.slug == null) {
      uniquePurchaseModeKeys.add(mapKey);
    } else {
      uniquePurchases.set(mapKey, r.slug);
    }
  }

  return { lineOverrides, merchantRules, uniquePurchases, uniquePurchaseModeKeys };
}

export function resolveCcExpensePurchaseKey(statementLineId: number): string {
  const ctx = loadCcStatementLineExpenseCtx(statementLineId);
  if (!ctx) return buildExpenseKey({ kind: "line_fallback_missing", lineId: statementLineId });
  return stableCcExpensePurchaseKeyFromCtx(ctx);
}

function uniquePurchaseMapKey(accountId: number, purchaseKey: string): string {
  return `${accountId}|${purchaseKey}`;
}

/** The general category rule for a bank merchant (global, keyed on its vendor). */
export function resolveMerchantCategorySlug(merchantKey: string, merchantRules: ExpenseCategoryRules): string | null {
  return generalRuleCategory(merchantRules, merchantKey);
}

type ResolveCcExpenseCategoryOpts = {
  statementLineId: number;
  accountId: number;
  merchantKey: string;
  purchaseKey: string;
  lineOverrides: Map<number, string>;
  merchantRules: ExpenseCategoryRules;
  uniquePurchases: Map<string, string>;
  uniquePurchaseModeKeys?: Set<string>;
};

export function resolveCcExpenseCategorySlug(opts: ResolveCcExpenseCategoryOpts): string {
  return resolveCcExpenseCategory(opts).slug;
}

/**
 * A line's category, and whether only the bank's name for the charge decided it: the general rule
 * (keyed on the vendor), an «Único» row with no category yet, or nothing at all («sin categoría» by
 * default). A document naming the charge's real vendor (a subscription) or a specific rule for the
 * line's link may then place the line instead; an «Único» category, a line override and the
 * traspaso / cancelled-plan rules are about this line and stay.
 */
export function resolveCcExpenseCategory(opts: ResolveCcExpenseCategoryOpts): { slug: string; fromBankName: boolean } {
  const assigned = resolveAssignedCcExpenseCategory(opts);
  if (assigned == null) return { slug: UNCLASSIFIED_CC_EXPENSE_SLUG, fromBankName: true };
  return { slug: assigned.slug, fromBankName: assigned.byMerchantRule };
}

function resolveAssignedCcExpenseCategory(opts: ResolveCcExpenseCategoryOpts): { slug: string; byMerchantRule: boolean } | null {
  let byMerchantRule = false;
  const slug = resolveAssignedCcExpenseCategorySlug(opts, () => {
    byMerchantRule = true;
  });
  return slug == null ? null : { slug, byMerchantRule };
}

function resolveAssignedCcExpenseCategorySlug(opts: ResolveCcExpenseCategoryOpts, onMerchantRule: () => void): string | null {
  const uniqueKey = uniquePurchaseMapKey(opts.accountId, opts.purchaseKey);
  const uniqueSlug = opts.uniquePurchases.get(uniqueKey);
  if (uniqueSlug != null) return uniqueSlug;

  if (opts.uniquePurchaseModeKeys?.has(uniqueKey)) {
    onMerchantRule();
    return UNCLASSIFIED_CC_EXPENSE_SLUG;
  }

  const lineSlug = opts.lineOverrides.get(opts.statementLineId);
  if (lineSlug) return lineSlug;

  if (isCcTraspasoDeudaMerchant(opts.merchantKey)) {
    return NO_CUENTA_CC_EXPENSE_SLUG;
  }

  if (!isGenericTransferMerchantKey(opts.merchantKey)) {
    const merchantSlug = resolveMerchantCategorySlug(opts.merchantKey, opts.merchantRules);
    if (merchantSlug) {
      onMerchantRule();
      return merchantSlug;
    }
  }

  if (isCancelledInstallmentPurchaseKey(opts.accountId, opts.purchaseKey)) {
    return NO_CUENTA_CC_EXPENSE_SLUG;
  }

  return null;
}

function resolveInstallmentPurchaseIdsFromKey(
  accountId: number,
  purchaseKey: string
): number[] {
  const key = parseExpenseKey(purchaseKey);
  if (key?.kind === "installment") return [key.purchaseId];
  if (key?.kind === "installment_pr") {
    const hits = db
      .prepare(
        `SELECT DISTINCT purchase_id FROM cc_installment_payments WHERE parser_row_id = ?`
      )
      .all(key.parserRowId) as { purchase_id: number }[];
    return hits.map((h) => h.purchase_id);
  }
  if (key?.kind === "installment_h") {
    // A statement plan's identity key, of its twin occurrence: a plan not from a statement answers
    // to its id instead (`planPurchaseKey`).
    const rows = db
      .prepare(
        `SELECT id, merchant, ${minorAmountSql("total_amount_minor", "currency")} AS total_amount, currency FROM cc_installment_purchases
         WHERE account_id = ? AND date(purchase_date) = date(?) AND cuotas_totales = ?
           AND source <> 'manual' AND twin_index = ?`
      )
      .all(accountId, key.purchaseIso, key.cuotasTotal, key.twin ?? 0) as {
      id: number;
      merchant: string | null;
      total_amount: number;
      currency: string;
    }[];
    return rows
      .filter((r) => normalizeCcExpenseMerchantKey(r.merchant) === key.merchantKey)
      // When the key carries a total, disambiguate same-identity purchases by amount.
      .filter((r) => key.totalMinor == null || planKeyTotalIn(r.total_amount, r.currency) === key.totalMinor)
      .map((r) => r.id);
  }
  return [];
}

function isCancelledInstallmentPurchaseKey(accountId: number, purchaseKey: string): boolean {
  const purchaseIds = resolveInstallmentPurchaseIdsFromKey(accountId, purchaseKey);
  if (purchaseIds.length === 0) return false;
  const cancelled = cancelledInstallmentPurchaseIdsForAccount(accountId);
  return purchaseIds.some((id) => cancelled.has(id));
}

export function lineHasUniquePurchaseMode(
  accountId: number,
  purchaseKey: string,
  uniquePurchases: Map<string, string>,
  uniquePurchaseModeKeys?: Set<string>
): boolean {
  const key = uniquePurchaseMapKey(accountId, purchaseKey);
  return (
    uniquePurchases.has(key) ||
    (uniquePurchaseModeKeys?.has(key) ?? false)
  );
}

/** Único from persisted row or generic transfer / Mercado Capitales template merchants. */
export function categoryUniqueForExpenseLine(
  accountId: number,
  purchaseKey: string,
  merchantKey: string,
  uniquePurchases: Map<string, string>,
  uniquePurchaseModeKeys?: Set<string>
): boolean {
  if (
    lineHasUniquePurchaseMode(
      accountId,
      purchaseKey,
      uniquePurchases,
      uniquePurchaseModeKeys
    )
  ) {
    return true;
  }
  return isGenericTransferMerchantKey(merchantKey);
}

/**
 * Persist Único row for generic merchants (idempotent). Keeps merchant rules from
 * applying comercio-wide after cartola imports that post-date the one-time migration backfill.
 */
export function ensureGenericUniquePurchaseRow(
  accountId: number,
  purchaseKey: string,
  merchantKey: string,
  opts?: { statementLineId?: number; categoryId?: number | null }
): boolean {
  if (!isGenericTransferMerchantKey(merchantKey)) return false;
  // Traspaso-deuda lines resolve to no_cuenta via the derived branch in
  // resolveCcExpenseCategorySlug; an auto-created NULL-category row here would put the
  // purchase in Único-sin-categoría mode, which short-circuits resolution to
  // «Sin clasificar» before that branch. Only an explicit user clear may write that row.
  if (isCcTraspasoDeudaMerchant(merchantKey)) return false;
  if (getFlowCategory(accountId, purchaseKey) != null) return false;

  let categoryId: number | null = opts?.categoryId ?? null;
  if (categoryId == null && opts?.statementLineId != null) {
    const lc = db
      .prepare(
        `SELECT category_id FROM cc_expense_line_categories WHERE statement_line_id = ?`
      )
      .get(opts.statementLineId) as { category_id: number } | undefined;
    categoryId = lc?.category_id ?? null;
  }

  return putFlowCategory(accountId, purchaseKey, categoryId, "keep", "automatic");
}

/** Persist + register Único mode for generic merchants (same request + DB). */
export function registerGenericUniquePurchaseMode(
  accountId: number,
  purchaseKey: string,
  merchantKey: string,
  uniquePurchaseModeKeys: Set<string>,
  opts?: { statementLineId?: number; categoryId?: number | null }
): void {
  if (!isGenericTransferMerchantKey(merchantKey)) return;
  // Traspaso-deuda: never enter Único-sin-categoría mode — see ensureGenericUniquePurchaseRow.
  if (isCcTraspasoDeudaMerchant(merchantKey)) return;
  ensureGenericUniquePurchaseRow(accountId, purchaseKey, merchantKey, opts);
  uniquePurchaseModeKeys.add(uniquePurchaseMapKey(accountId, purchaseKey));
}

/**
 * The categories that reading the expenses files on a plain bank line by itself (`registerUniquePurchaseMode`):
 * none, on a transfer that prints no name, or the one that says the pesos stayed the owner's. The same one filed
 * by a person (`set_by`) is theirs.
 */
export const FILED_BY_READING_SQL = `(set_by = 'automatic' AND (category_id IS NULL OR category_id IN (SELECT id FROM cc_expense_categories WHERE slug IN ('${CHECKING_INTERNAL_TRANSFER_CC_EXPENSE_SLUG}', '${DEPOSITS_CC_EXPENSE_SLUG}'))))`;

/** Persist + register Único for auto deposit-match lines (any merchant key). Returns whether it is filed so: a person's own category stays. */
export function registerUniquePurchaseMode(
  accountId: number,
  purchaseKey: string,
  categoryId: number | null,
  uniquePurchaseModeKeys: Set<string>
): boolean {
  // Runs while the expense lines build (a read): write only a change, since any write statement
  // drops every database-state memo.
  const stored = getFlowCategory(accountId, purchaseKey);
  if (stored?.set_by !== "person" && stored?.category_id !== categoryId) {
    putFlowCategory(accountId, purchaseKey, categoryId, "replace", "automatic");
  }
  uniquePurchaseModeKeys.add(uniquePurchaseMapKey(accountId, purchaseKey));
  return stored?.set_by !== "person" || stored.category_id === categoryId;
}

/**
 * Takes back a category that reading the expenses filed on a line for its pesos, once the line proves to be no deposit's:
 * left there, it would read as a person's word for one. A person's own stays. Writes only when there is one.
 */
export function dropCategoryFiledByReading(
  movementId: number,
  accountId: number,
  purchaseKey: string,
  uniquePurchases: Map<string, string>,
  uniquePurchaseModeKeys: Set<string>
): void {
  const mine = `flow_id = ? AND category_id IS NOT NULL AND ${FILED_BY_READING_SQL}`;
  const flowId = movementFlowId(movementId);
  if (db.prepare(`SELECT 1 FROM flow_categories WHERE ${mine}`).get(flowId) == null) return;
  db.prepare(`DELETE FROM flow_categories WHERE ${mine}`).run(flowId);
  uniquePurchases.delete(uniquePurchaseMapKey(accountId, purchaseKey));
  uniquePurchaseModeKeys.delete(uniquePurchaseMapKey(accountId, purchaseKey));
}

export type CcStatementLineExpenseCtx = {
  account_id: number;
  installment_flag: number;
  merchant: string | null;
  transaction_date: string | null;
  posting_date: string | null;
  nro_cuota_total: number | null;
  /** The line's printed cuota, in its own currency (null when the line carries none to compare). */
  line_cuota: StatementLineCuota | null;
  /** Ledger `total_amount` for the installment purchase (disambiguates same-identity purchases), in `currency`. */
  installment_plan_total: number | null;
  /** The line's currency (its statement's: a plan's total is in its cuota lines' currency); set with a total. */
  currency?: string;
  parser_row_id: string | null;
  /** The plan the line was matched to at import (its payment row), when it has one. */
  ledger_plan?: LedgerPlanOfLine | null;
};

/** The plan a statement cuota line was matched to (`cc_installment_payments.parser_row_id`). */
type LedgerPlanOfLine = { id: number; source: string; twin_index: number; total_amount: number; currency: string };

/**
 * Canonical `installment-h:` key. Includes the ledger total so two purchases that share
 * account/date/cuotas/merchant but differ by amount get distinct keys; without a total (no ledger
 * plan) it is the identity-only form. The total is the plan's, in its currency (`totalCurrency`, any
 * currency the card bills in), and the key states it in that currency's minor units
 * (`planKeyTotalIn`: whole pesos, a dollar plan's cents) without naming the currency — flows are keyed
 * by it, so two plans of one card in different currencies must never produce one key
 * ({@link assertPlanKeysOneCurrency}).
 */
export function stableInstallmentHPurchaseKeyFromLedgerArgs(opts: {
  accountId: number;
  purchaseDateIso: string;
  cuotasTotales: number;
  totalAmount?: number | null;
  /** The total's currency (the plan's); required with a total. */
  totalCurrency?: string;
  merchant: string | null | undefined;
  /** The plan's `twin_index` (identical purchases on one statement); 0 / absent for the first. */
  twinIndex?: number;
}): string | null {
  const merchantKey = normalizeCcExpenseMerchantKey(opts.merchant);
  if (!opts.purchaseDateIso || !merchantKey || opts.cuotasTotales <= 0) return null;
  const total = opts.totalAmount;
  const hasTotal = total != null && Number.isFinite(total);
  if (hasTotal && opts.totalCurrency == null) {
    throw new Error(`installment-h key (account ${opts.accountId}, ${opts.purchaseDateIso}): a plan total with no currency`);
  }
  return buildExpenseKey({
    kind: "installment_h",
    accountId: opts.accountId,
    purchaseIso: opts.purchaseDateIso,
    cuotasTotal: opts.cuotasTotales,
    totalMinor: hasTotal ? planKeyTotalIn(total, opts.totalCurrency!) : null,
    merchantKey,
    ...(opts.twinIndex ? { twin: opts.twinIndex } : {}),
  });
}

/**
 * The key of one plan: a plan not from a statement (`source = 'manual'`: hand-entered, converted
 * from a line, written from the card feed) by its id (`installment:<id>`), since only its id tells
 * it apart from an identical purchase beside it; a statement plan by its identity
 * ({@link stableInstallmentHPurchaseKeyFromLedgerArgs}), the key its statement cuota lines carry.
 */
export function planPurchaseKey(
  accountId: number,
  plan: {
    id: number;
    source: string;
    purchase_date: string;
    cuotas_totales: number;
    total_amount: number;
    /** The plan's currency. */
    currency: string;
    merchant: string | null;
    twin_index?: number;
  }
): string | null {
  if (plan.source === "manual") return buildExpenseKey({ kind: "installment", purchaseId: plan.id });
  return stableInstallmentHPurchaseKeyFromLedgerArgs({
    accountId,
    purchaseDateIso: plan.purchase_date.length >= 10 ? plan.purchase_date.slice(0, 10) : plan.purchase_date,
    cuotasTotales: plan.cuotas_totales,
    totalAmount: plan.total_amount,
    totalCurrency: plan.currency,
    merchant: plan.merchant,
    twinIndex: plan.twin_index,
  });
}

/**
 * Fails fast when two plans of the card in different currencies produce one expense key
 * ({@link planPurchaseKey}): an `installment-h:` key states the plan total in minor units without
 * the currency (flows are keyed by it, so it does not change), and a peso plan of 15.000 and a
 * dollar plan of 150,00 bought the same day, at the same merchant, in the same count would share a
 * flow. The writer that wrote a statement plan (the ledger merge) asks inside its transaction, so
 * nothing is written; the error names both plans.
 */
export function assertPlanKeysOneCurrency(accountId: number): void {
  const byKey = new Map<string, { id: number; currency: string }>();
  for (const p of planRows([accountId])) {
    const key = planPurchaseKey(accountId, p);
    if (key == null) continue;
    const prev = byKey.get(key);
    if (prev == null) {
      byKey.set(key, p);
      continue;
    }
    if (prev.currency !== p.currency) {
      throw new Error(
        `Account ${accountId}: cuota plans ${prev.id} (${prev.currency.toUpperCase()}) and ${p.id} (${p.currency.toUpperCase()}) ` +
          `produce one expense key ${key} — plans in two currencies cannot share a flow`
      );
    }
  }
}

/** Stable across PDF reimports (uses parser_row_id / installment-h, not DB line id). */
export function stableCcExpensePurchaseKeyFromCtx(ctx: CcStatementLineExpenseCtx): string {
  if (ctx.installment_flag === 1) {
    // A cuota line matched to a plan not from a statement carries that plan's key, by its id.
    if (ctx.ledger_plan?.source === "manual") return buildExpenseKey({ kind: "installment", purchaseId: ctx.ledger_plan.id });
    const purchaseIso = purchaseDateIsoFromLine(ctx);
    if (purchaseIso && ctx.nro_cuota_total != null && ctx.nro_cuota_total > 0) {
      const hKey = stableInstallmentHPurchaseKeyFromLedgerArgs({
        accountId: ctx.account_id,
        purchaseDateIso: purchaseIso,
        cuotasTotales: ctx.nro_cuota_total,
        totalAmount: ctx.installment_plan_total,
        // The plan's total is in the plan's currency: its cuota lines' (their statement's).
        totalCurrency: ctx.ledger_plan?.currency ?? ctx.currency,
        merchant: ctx.merchant,
        // Identical purchases on one statement: the line's own plan says which one it is.
        twinIndex: ctx.ledger_plan?.twin_index,
      });
      if (hKey) return hKey;
    }
    const parserRowId = String(ctx.parser_row_id ?? "").trim();
    if (parserRowId && !parserRowId.startsWith("synthetic:")) {
      return buildExpenseKey({ kind: "installment_pr", parserRowId });
    }
  }
  return oneShotCardLineExpenseKey({
    accountId: ctx.account_id,
    parserRowId: ctx.parser_row_id,
    merchant: ctx.merchant,
    purchaseIso: purchaseDateIsoFromLine(ctx),
  });
}

function purchaseDateIsoFromLine(ctx: CcStatementLineExpenseCtx): string | null {
  return (
    parseDdMmYyToIso(ctx.transaction_date ?? "") ??
    parseDdMmYyToIso(ctx.posting_date ?? "")
  );
}

/**
 * Whether a candidate line's printed cuota (`row`) is a cuota of the plan whose cuota line printed
 * `anchor`, each in its line's currency. Lines in two currencies never match. One rule for every
 * currency: two cuotas match when they are the same cuota to the currency's smallest coin, or — the
 * anchor's plan total known (`plan.total`) and the plan in the lines' currency (`plan.currency`) —
 * both cuotas of that plan (`printedCuotaFitsPlan`, counted in that currency's minor digits): amounts
 * the issuer's split of its total gives (the regular cuota or the last, which absorbs up to N − 1
 * coins of remainder) or cuotas statements printed for the anchor's plan (`plan.planId`; an interest
 * plan's cuotas are no split of its total). Never a band.
 */
function cuotaAmountMatches(
  anchorCuota: StatementLineCuota | null,
  rowCuota: StatementLineCuota,
  plan: { accountId: number; total: number | null; currency: string | null; cuotas: number; planId: number | null }
): boolean {
  if (anchorCuota == null) return rowCuota.amount == null;
  if (anchorCuota.currency !== rowCuota.currency) return false;
  const currency = anchorCuota.currency;
  const anchor = anchorCuota.amount ?? null;
  const row = rowCuota.amount ?? null;
  if (anchor == null || row == null || !Number.isFinite(anchor) || !Number.isFinite(row) || anchor <= 0 || row <= 0) {
    return anchor === row;
  }
  if (sameCoin(anchor, row, currency)) return true;
  if (plan.total == null || plan.currency !== currency) return false;
  const split = ccCuotaSplitRuleForAccount(plan.accountId);
  const printedCuotas = plan.planId == null ? [] : printedCuotasOfPlan(plan.planId);
  const facts = { total: plan.total, cuotas: plan.cuotas, split, printedCuotas };
  const digits = currencyMinorDigits(currency);
  return printedCuotaFitsPlan(facts, anchor, digits) && printedCuotaFitsPlan(facts, row, digits);
}

type StatementLineCtxRow = Omit<CcStatementLineExpenseCtx, "installment_plan_total" | "line_cuota"> & {
  cuota_amount: number | null;
  currency: string;
};

const STATEMENT_LINE_CTX_SQL = `SELECT l.id AS statement_line_id, s.account_id, l.installment_flag, l.merchant, l.transaction_date,
        l.posting_date, l.nro_cuota_total, l.parser_row_id, ${minorAmountSql("l.cuota_amount_minor", "l.currency")} AS cuota_amount, l.currency
 FROM cc_statement_lines l
 JOIN cc_statements s ON s.id = l.statement_id`;

/**
 * A statement line's context row. Outside a transaction every line's row is read in one query per
 * database state (the expense lines ask for each card line twice per build); inside one — an import
 * writing lines and reading them back — the line alone, so a write does not reload them all.
 */
function statementLineCtxRow(statementLineId: number): StatementLineCtxRow | undefined {
  if (dbInTransaction()) {
    const row = db.prepare(`${STATEMENT_LINE_CTX_SQL} WHERE l.id = ?`).get(statementLineId) as
      | (StatementLineCtxRow & { statement_line_id: number })
      | undefined;
    return row && withoutLineId(row);
  }
  return dbStateMemo("cc.statement_line_ctx_rows", 0, () => {
    const out = new Map<number, StatementLineCtxRow>();
    for (const row of db.prepare(STATEMENT_LINE_CTX_SQL).all() as (StatementLineCtxRow & { statement_line_id: number })[]) {
      out.set(row.statement_line_id, withoutLineId(row));
    }
    return out;
  }).get(statementLineId);
}

function withoutLineId(row: StatementLineCtxRow & { statement_line_id: number }): StatementLineCtxRow {
  const { statement_line_id: _id, ...rest } = row;
  return rest;
}

export function loadCcStatementLineExpenseCtx(statementLineId: number): CcStatementLineExpenseCtx | null {
  const row = statementLineCtxRow(statementLineId);
  if (!row) return null;
  const { cuota_amount, ...rest } = row;
  const { currency } = row;
  const ctx = { ...rest, line_cuota: { amount: cuota_amount, currency } };
  const ledger_plan = ctx.installment_flag === 1 ? ledgerPlanViaPaymentRow(ctx.account_id, ctx.parser_row_id) : null;
  // The line's own plan gives its total (tier 1 of `installmentLedgerTotalForStatementLine`).
  const installment_plan_total =
    ledger_plan != null
      ? ledger_plan.total_amount
      : installmentLedgerTotalForCtx(ctx, { amount: cuota_amount, currency });
  return { ...ctx, installment_plan_total, ledger_plan };
}

/** Ledger total for a statement cuota line — see {@link installmentLedgerTotalForStatementLine}. */
function installmentLedgerTotalForCtx(
  ctx: Omit<CcStatementLineExpenseCtx, "installment_plan_total">,
  lineCuota: StatementLineCuota
): number | null {
  if (ctx.installment_flag !== 1) return null;
  return installmentLedgerTotalForStatementLine({
    accountId: ctx.account_id,
    purchaseDateIso:
      parseDdMmYyToIso(ctx.transaction_date ?? "") ?? parseDdMmYyToIso(ctx.posting_date ?? ""),
    cuotasTotales: ctx.nro_cuota_total,
    merchant: ctx.merchant,
    parserRowId: ctx.parser_row_id,
    lineCuota,
  });
}

/** A statement cuota line's printed cuota, in the line's own currency (`cc_statement_lines.cuota_amount`). */
export type StatementLineCuota = { amount: number | null | undefined; currency: string };

/**
 * Ledger `total_amount` for an installment STATEMENT line, the value that puts the total
 * segment into its `installment-h:` key. Three tiers, so two same-identity plans (same
 * account/date/cuotas/merchant, different amount — a facturado paid as two POS transactions on
 * the same day) still stamp the with-total key their plan-derived cuotas already carry:
 *
 * 1. the line's own ledger payment row (`cc_installment_payments.parser_row_id`, written when the
 *    statement was matched to the ledger) — exact;
 * 2. identity, when every statement plan that matches carries one total
 *    (by identity: date, merchant, cuota count) — twin plans of identical purchases share it;
 * 3. among same-identity statement plans of different totals, the unique plan of which the line's
 *    printed cuota is one cuota, read in the line's own currency, which must be the plan's (the
 *    card's frame): one of the cuotas statements printed for it, or of the amounts the issuer's split
 *    of its total gives — to the coin (`printedCuotaFitsPlan`).
 *
 * Tiers 2 and 3 are `cards/planIdentityTotals.ts`, which the key resolver (`flowKeyResolve.ts`)
 * reads too: one candidate set (statement plans only; a plan not from a statement answers to its id).
 *
 * Null otherwise → the legacy no-total key. Every caller that stamps `installment_total_clp` on a
 * statement line must go through here, so the stamped total and the resolved key agree.
 */
export function installmentLedgerTotalForStatementLine(args: {
  accountId: number;
  purchaseDateIso: string | null;
  cuotasTotales: number | null;
  merchant: string | null | undefined;
  parserRowId: string | null | undefined;
  lineCuota: StatementLineCuota;
}): number | null {
  const cuotas = args.cuotasTotales;
  if (cuotas == null || !Number.isFinite(cuotas) || cuotas <= 0) return null;
  const viaPayment = installmentLedgerTotalViaPaymentRow(args.accountId, args.parserRowId);
  if (viaPayment != null) return viaPayment;
  const merchantKey = normalizeCcExpenseMerchantKey(args.merchant);
  if (!args.purchaseDateIso || !merchantKey) return null;
  const totals = identityPlanTotals(
    db,
    { accountId: args.accountId, purchaseIso: args.purchaseDateIso, cuotasTotales: cuotas, merchantKey },
    currencyMinorDigits
  );
  const picked = identityPlanTotalForCuotaLine(totals, args.lineCuota, cuotas, ccCuotaSplitRuleForAccount(args.accountId), currencyMinorDigits);
  return picked?.total ?? null;
}

/**
 * Ledger total of the plan a statement cuota line was matched to at import
 * (`cc_installment_payments.parser_row_id`), or null when the line has no payment row (cuota-00
 * preambles, legacy summary rows). Throws when the row points at several plans or at another
 * account's plan: that is an inconsistent ledger, never something to guess around.
 */
function installmentLedgerTotalViaPaymentRow(
  accountId: number,
  parserRowId: string | null | undefined
): number | null {
  const plan = ledgerPlanViaPaymentRow(accountId, parserRowId);
  return plan == null ? null : plan.total_amount;
}

const PLANS_OF_PAYMENT_ROW_SQL = `SELECT DISTINCT pay.parser_row_id, p.id, p.account_id, ${minorAmountSql("p.total_amount_minor", "p.currency")} AS total_amount, p.currency, p.source, p.twin_index
 FROM cc_installment_payments pay
 JOIN cc_installment_purchases p ON p.id = pay.purchase_id`;

type PlanOfPaymentRow = LedgerPlanOfLine & { account_id: number };

/**
 * The plans a payment row (`parser_row_id`) is matched to: outside a transaction all of them read in
 * one query per database state, inside one the row's alone (as {@link statementLineCtxRow}).
 */
function plansOfPaymentRow(parserRowId: string): readonly PlanOfPaymentRow[] {
  const strip = ({ parser_row_id: _prid, ...plan }: PlanOfPaymentRow & { parser_row_id: string }): PlanOfPaymentRow => plan;
  if (dbInTransaction()) {
    return (db.prepare(`${PLANS_OF_PAYMENT_ROW_SQL} WHERE pay.parser_row_id = ?`).all(parserRowId) as (PlanOfPaymentRow & { parser_row_id: string })[]).map(strip);
  }
  return (
    dbStateMemo("cc.plans_of_payment_row", 0, () => {
      const out = new Map<string, PlanOfPaymentRow[]>();
      for (const row of db.prepare(`${PLANS_OF_PAYMENT_ROW_SQL} WHERE pay.parser_row_id IS NOT NULL`).all() as (PlanOfPaymentRow & {
        parser_row_id: string;
      })[]) {
        const list = out.get(row.parser_row_id) ?? [];
        list.push(strip(row));
        out.set(row.parser_row_id, list);
      }
      return out;
    }).get(parserRowId) ?? []
  );
}

/** The plan a statement cuota line was matched to at import; see {@link installmentLedgerTotalViaPaymentRow}. */
function ledgerPlanViaPaymentRow(accountId: number, parserRowId: string | null | undefined): LedgerPlanOfLine | null {
  const prid = String(parserRowId ?? "").trim();
  if (!prid || prid.startsWith("synthetic:")) return null;
  const rows = plansOfPaymentRow(prid);
  if (rows.length === 0) return null;
  if (rows.length > 1) {
    throw new Error(
      `cc_installment_payments.parser_row_id ${prid} maps to ${rows.length} plans (${rows
        .map((r) => r.id)
        .join(", ")})`
    );
  }
  const plan = rows[0]!;
  if (plan.account_id !== accountId) {
    throw new Error(
      `cc_installment_payments.parser_row_id ${prid} maps to plan ${plan.id} on account ${plan.account_id}, but the statement line is on account ${accountId}`
    );
  }
  return { id: plan.id, source: plan.source, twin_index: plan.twin_index, total_amount: plan.total_amount, currency: plan.currency };
}

/** The cuota amounts the statements printed for a plan (its indexed `cc_installment_payments`), in its currency. */
function printedCuotasOfPlan(planId: number): number[] {
  return (
    db.prepare(`SELECT ${minorAmountSql("amount_minor", "currency")} AS amount FROM cc_installment_payments WHERE purchase_id = ? AND cuota_current >= 1`).all(planId) as {
      amount: number;
    }[]
  ).map((r) => r.amount);
}

/** Statement line ids that share one installment purchase (cuotas 1..N). */
export function listInstallmentPurchaseSiblingStatementLineIds(statementLineId: number): number[] {
  return installmentPurchaseSiblingStatementLines(statementLineId).line_ids;
}

export type InstallmentPurchaseSiblings = {
  line_ids: number[];
  /**
   * Set when the line has no ledger link and the lines that look like its purchase belong to plans
   * of different totals: nothing is spread (`line_ids` is the line alone) and these are the plans.
   */
  ambiguous_plan_ids: number[] | null;
};

/**
 * The statement lines of one installment purchase. A cuota line the ledger matched names its plan
 * (`cc_installment_payments.parser_row_id`) and the plan names its lines. A line with no payment
 * row — a statement's 00/N «compras en cuotas del período» row, which bills nothing, or a line with
 * no parser row — falls back to the lines of the same identity (merchant, purchase day, cuota
 * count, cuota amount), but only while those all belong to one plan (twins share one total and one
 * key): when they span plans of different totals nothing is spread and the plans are reported.
 */
export function installmentPurchaseSiblingStatementLines(statementLineId: number): InstallmentPurchaseSiblings {
  const ctx = loadCcStatementLineExpenseCtx(statementLineId);
  if (!ctx || ctx.installment_flag !== 1) return { line_ids: [statementLineId], ambiguous_plan_ids: null };

  const planId = planIdOfParserRow(ctx.parser_row_id);
  if (planId != null) {
    const viaLedger = statementLineIdsOfPlan(ctx.account_id, planId);
    if (viaLedger.length > 0) return { line_ids: viaLedger, ambiguous_plan_ids: null };
  }

  const candidates = listInstallmentSiblingCandidatesByIdentity(ctx);
  const plans = new Map<number, number>();
  for (const c of candidates) {
    const p = planIdOfParserRow(c.parser_row_id);
    if (p == null) continue;
    const plan = stmtPlanTotal.get(p) as { total_amount: number; currency: string };
    plans.set(p, plan.total_amount);
  }
  if (new Set(plans.values()).size > 1) {
    return { line_ids: [statementLineId], ambiguous_plan_ids: [...plans.keys()].sort((a, b) => a - b) };
  }
  const ids = candidates.map((c) => c.id);
  return { line_ids: ids.length > 0 ? ids : [statementLineId], ambiguous_plan_ids: null };
}

const stmtPlanOfParserRow = db.prepare(
  `SELECT DISTINCT purchase_id FROM cc_installment_payments WHERE parser_row_id = ?`
);
const stmtParserRowsOfPlan = db.prepare(
  `SELECT parser_row_id FROM cc_installment_payments
   WHERE purchase_id = ?
     AND parser_row_id IS NOT NULL
     AND parser_row_id NOT LIKE 'synthetic:%'`
);
const stmtLineOfParserRow = db.prepare(
  `SELECT l.id FROM cc_statement_lines l
   JOIN cc_statements s ON s.id = l.statement_id
   WHERE s.account_id = ? AND l.parser_row_id = ?`
);
const stmtPlanTotal = db.prepare(`SELECT ${minorAmountSql("total_amount_minor", "currency")} AS total_amount, currency FROM cc_installment_purchases WHERE id = ?`);
const stmtInstallmentLinesByCuotaCount = db.prepare(
  `SELECT l.id, l.merchant, l.transaction_date, l.posting_date, l.parser_row_id,
          ${minorAmountSql("l.cuota_amount_minor", "l.currency")} AS cuota_amount, l.currency
   FROM cc_statement_lines l
   JOIN cc_statements s ON s.id = l.statement_id
   WHERE s.account_id = ? AND l.installment_flag = 1 AND l.nro_cuota_total = ?`
);

/** The plan a statement line's parser row was matched to (null when it has none). Throws on two. */
function planIdOfParserRow(parserRowId: string | null | undefined): number | null {
  const prid = String(parserRowId ?? "").trim();
  if (!prid || prid.startsWith("synthetic:")) return null;
  const rows = stmtPlanOfParserRow.all(prid) as { purchase_id: number }[];
  if (rows.length > 1) {
    throw new Error(`cc_installment_payments.parser_row_id ${prid} maps to ${rows.length} plans (${rows.map((r) => r.purchase_id).join(", ")})`);
  }
  return rows[0]?.purchase_id ?? null;
}

function statementLineIdsOfPlan(accountId: number, planId: number): number[] {
  const ids = new Set<number>();
  for (const { parser_row_id } of stmtParserRowsOfPlan.all(planId) as { parser_row_id: string }[]) {
    const hit = stmtLineOfParserRow.get(accountId, parser_row_id) as { id: number } | undefined;
    if (hit) ids.add(hit.id);
  }
  return [...ids].sort((a, b) => a - b);
}

/**
 * The plan an `installment-h:` key names when it is one of identical statement twins (its identity
 * has a plan of twin index > 0) and names exactly one plan; null otherwise, where the key's facts
 * name its lines.
 */
function statementTwinPlanOfKey(key: Extract<ExpenseKey, { kind: "installment_h" }>, text: string): number | null {
  const twins = db
    .prepare(
      `SELECT id, merchant FROM cc_installment_purchases
       WHERE account_id = ? AND date(purchase_date) = date(?) AND cuotas_totales = ?
         AND source <> 'manual' AND twin_index > 0`
    )
    .all(key.accountId, key.purchaseIso, key.cuotasTotal) as { id: number; merchant: string | null }[];
  if (!twins.some((p) => normalizeCcExpenseMerchantKey(p.merchant) === key.merchantKey)) return null;
  // An identity-only key (no total) may name several plans: then its facts name its lines.
  const plans = resolveInstallmentPurchaseIdsFromKey(key.accountId, text);
  return plans.length === 1 ? plans[0]! : null;
}

function listInstallmentSiblingIdsViaLedger(ctx: CcStatementLineExpenseCtx): number[] {
  const planId = planIdOfParserRow(ctx.parser_row_id);
  return planId == null ? [] : statementLineIdsOfPlan(ctx.account_id, planId);
}

/** Installment lines of the card with the line's merchant, purchase day, cuota count and cuota amount. */
function listInstallmentSiblingCandidatesByIdentity(
  ctx: CcStatementLineExpenseCtx
): { id: number; parser_row_id: string | null }[] {
  const purchaseIso = purchaseDateIsoFromLine(ctx);
  const merchantKey = normalizeCcExpenseMerchantKey(ctx.merchant);
  const cuotasTotal = ctx.nro_cuota_total;
  if (!purchaseIso || !merchantKey || cuotasTotal == null || cuotasTotal <= 0) return [];

  const candidates = stmtInstallmentLinesByCuotaCount.all(ctx.account_id, cuotasTotal) as {
    id: number;
    merchant: string | null;
    transaction_date: string | null;
    posting_date: string | null;
    parser_row_id: string | null;
    cuota_amount: number | null;
    currency: string;
  }[];

  const anchorCuota = ctx.line_cuota;
  const out: { id: number; parser_row_id: string | null }[] = [];
  for (const row of candidates) {
    if (normalizeCcExpenseMerchantKey(row.merchant) !== merchantKey) continue;
    const rowCtx: CcStatementLineExpenseCtx = {
      account_id: ctx.account_id,
      installment_flag: 1,
      merchant: row.merchant,
      transaction_date: row.transaction_date,
      posting_date: row.posting_date,
      nro_cuota_total: cuotasTotal,
      line_cuota: { amount: row.cuota_amount, currency: row.currency },
      installment_plan_total: null,
      parser_row_id: null,
    };
    if (purchaseDateIsoFromLine(rowCtx) !== purchaseIso) continue;
    if (!cuotaAmountMatches(anchorCuota, { amount: row.cuota_amount, currency: row.currency }, {
        accountId: ctx.account_id,
        total: ctx.installment_plan_total,
        currency: ctx.ledger_plan?.currency ?? ctx.currency ?? null,
        cuotas: cuotasTotal,
        planId: ctx.ledger_plan?.id ?? null,
      })) {
      continue;
    }
    out.push({ id: row.id, parser_row_id: row.parser_row_id });
  }
  return out.sort((a, b) => a.id - b.id);
}

/**
 * Statement line ids for an `installment-h:` purchase key (manual ledger contract).
 * When `applyCuotaAmountFilter` is true, `anchorCuota` disambiguates same-day contracts (statement anchor).
 */
function listInstallmentHHeuristicStatementLineIds(
  accountId: number,
  purchaseIso: string,
  nroTotal: number,
  merchantKey: string,
  anchorCuota: StatementLineCuota | null,
  applyCuotaAmountFilter: boolean,
  /** The anchor line's plan total (`installment_plan_total`) and plan, when known. */
  anchorPlan: { total: number | null; currency: string | null; planId: number | null } = { total: null, currency: null, planId: null }
): number[] {
  const heuristicCtx: CcStatementLineExpenseCtx = {
    account_id: accountId,
    installment_flag: 1,
    merchant: merchantKey,
    transaction_date: null,
    posting_date: null,
    nro_cuota_total: nroTotal,
    line_cuota: anchorCuota,
    installment_plan_total: null,
    parser_row_id: null,
  };
  const candidates = db
    .prepare(
      `SELECT l.id, l.merchant, l.transaction_date, l.posting_date, ${minorAmountSql("l.cuota_amount_minor", "l.currency")} AS cuota_amount, l.currency
       FROM cc_statement_lines l
       JOIN cc_statements s ON s.id = l.statement_id
       WHERE s.account_id = ? AND l.installment_flag = 1 AND l.nro_cuota_total = ?`
    )
    .all(accountId, nroTotal) as {
    id: number;
    merchant: string | null;
    transaction_date: string | null;
    posting_date: string | null;
    cuota_amount: number | null;
    currency: string;
  }[];
  const out: number[] = [];
  for (const row of candidates) {
    if (normalizeCcExpenseMerchantKey(row.merchant) !== merchantKey) continue;
    const rowCtx: CcStatementLineExpenseCtx = {
      ...heuristicCtx,
      merchant: row.merchant,
      transaction_date: row.transaction_date,
      posting_date: row.posting_date,
      line_cuota: { amount: row.cuota_amount, currency: row.currency },
    };
    if (purchaseDateIsoFromLine(rowCtx) !== purchaseIso) continue;
    if (
      applyCuotaAmountFilter &&
      !cuotaAmountMatches(heuristicCtx.line_cuota, { amount: row.cuota_amount, currency: row.currency }, {
        accountId,
        total: anchorPlan.total,
        currency: anchorPlan.currency,
        cuotas: nroTotal,
        planId: anchorPlan.planId,
      })
    ) {
      continue;
    }
    out.push(row.id);
  }
  return out.sort((a, b) => a - b);
}

/** All statement lines for one logical purchase (installment contract or single charge). */
export function listStatementLineIdsForPurchaseKey(
  statementLineId: number,
  purchaseKey?: string
): number[] {
  const key = parseExpenseKey(purchaseKey ?? resolveCcExpensePurchaseKey(statementLineId));
  const ctx = loadCcStatementLineExpenseCtx(statementLineId);
  if (!ctx) return [statementLineId];

  if (key?.kind === "installment") {
    const purchaseId = key.purchaseId;
    const parserRows = db
      .prepare(
        `SELECT parser_row_id FROM cc_installment_payments
         WHERE purchase_id = ?
           AND parser_row_id IS NOT NULL
           AND parser_row_id NOT LIKE 'synthetic:%'`
      )
      .all(purchaseId) as { parser_row_id: string }[];
    const ids = new Set<number>();
    const selOne = db.prepare(
      `SELECT l.id FROM cc_statement_lines l
       JOIN cc_statements s ON s.id = l.statement_id
       WHERE s.account_id = ? AND l.parser_row_id = ?`
    );
    for (const { parser_row_id } of parserRows) {
      const hit = selOne.get(ctx.account_id, parser_row_id) as { id: number } | undefined;
      if (hit) ids.add(hit.id);
    }
    const out = [...ids].sort((a, b) => a - b);
    return out.length > 0 ? out : [statementLineId];
  }

  if (key?.kind === "installment_h") {
    // Identical purchases on one statement print identical lines: a twin's lines are its plan's
    // (the payment rows), never found by their facts.
    const twinPlan = statementTwinPlanOfKey(key, purchaseKey ?? resolveCcExpensePurchaseKey(statementLineId));
    if (twinPlan != null) {
      const ids = statementLineIdsOfPlan(key.accountId, twinPlan);
      return ids.length > 0 ? ids : [statementLineId];
    }
    const out = listInstallmentHHeuristicStatementLineIds(
      key.accountId,
      key.purchaseIso,
      key.cuotasTotal,
      key.merchantKey,
      ctx.line_cuota,
      true,
      { total: ctx.installment_plan_total, currency: ctx.ledger_plan?.currency ?? ctx.currency ?? null, planId: ctx.ledger_plan?.id ?? null }
    );
    if (out.length > 0) return out;
    return listInstallmentPurchaseSiblingStatementLineIds(statementLineId);
  }

  if (key?.kind === "line_pr") {
    const parserRowId = key.parserRowId;
    const hit = db
      .prepare(
        `SELECT l.id FROM cc_statement_lines l
         JOIN cc_statements s ON s.id = l.statement_id
         WHERE s.account_id = ? AND l.parser_row_id = ?`
      )
      .get(ctx.account_id, parserRowId) as { id: number } | undefined;
    return hit ? [hit.id] : [statementLineId];
  }

  if (key?.kind === "installment_pr") {
    const parserRowId = key.parserRowId;
    const siblings = listInstallmentSiblingIdsViaLedger({
      ...ctx,
      parser_row_id: parserRowId,
    });
    if (siblings.length > 0) return siblings;
    return [statementLineId];
  }

  if (key?.kind === "line") return [key.lineId];

  return [statementLineId];
}

export function ccStatementLineBelongsToCreditCardGroup(statementLineId: number): {
  ok: boolean;
  account_id?: number;
  merchant?: string | null;
} {
  const allowed = new Set(listCreditCardMasterAccountIds());
  const row = db
    .prepare(
      `SELECT s.account_id, l.merchant
       FROM cc_statement_lines l
       JOIN cc_statements s ON s.id = l.statement_id
       WHERE l.id = ?`
    )
    .get(statementLineId) as { account_id: number; merchant: string | null } | undefined;

  if (!row || !allowed.has(row.account_id)) {
    return { ok: false };
  }
  return { ok: true, account_id: row.account_id, merchant: row.merchant };
}

function statementLineIdsForManualInstallmentHPurchaseKey(purchaseKey: string): number[] {
  const key = parseExpenseKey(purchaseKey);
  if (key?.kind !== "installment_h") return [];
  return listInstallmentHHeuristicStatementLineIds(
    key.accountId,
    key.purchaseIso,
    key.cuotasTotal,
    key.merchantKey,
    null,
    false
  );
}

/**
 * Where a category change on a plan's expense line lands (`expenseAssignmentWrites.ts`). Synthetic
 * consolidated installment rows use `statement_line_id = -cc_installment_purchases.id`; the change
 * goes under the plan's purchase key, replacing its printed cuota lines' own rows.
 */
export function ccPlanCategoryTarget(purchaseId: number): ExpenseCategoryTargetFacts {
  const pr = db
    .prepare(
      `SELECT id, account_id, source, purchase_date, cuotas_totales, ${minorAmountSql("total_amount_minor", "currency")} AS total_amount, currency, merchant FROM cc_installment_purchases WHERE id = ?`
    )
    .get(purchaseId) as
    | {
        id: number;
        account_id: number;
        source: string;
        purchase_date: string;
        cuotas_totales: number;
        total_amount: number;
        currency: string;
        merchant: string | null;
      }
    | undefined;
  if (!pr) {
    throw new InputError("manual installment purchase not found");
  }
  const allowed = new Set(listCreditCardMasterAccountIds());
  if (!allowed.has(pr.account_id)) {
    throw new InputError("account is not in credit card group");
  }
  const purchaseKey = planPurchaseKey(pr.account_id, pr);
  if (!purchaseKey) {
    throw new InputError("merchant and contract details required to classify manual installment");
  }
  return {
    source: "cc",
    accountId: pr.account_id,
    merchantKey: normalizeCcExpenseMerchantKey(pr.merchant),
    purchaseKey,
    siblingPurchaseKeys: [],
    lineCategoryRowIds: statementLineIdsForManualInstallmentHPurchaseKey(purchaseKey),
    marksDeclinedAuto: !isInstallmentContractKind(expenseKeyKind(purchaseKey)),
    clearsDeclinedAuto: true,
  };
}

/** Where a category change on a card line lands: its purchase key, and every line of that purchase. */
export function ccExpenseLineCategoryTarget(statementLineId: number): ExpenseCategoryTargetFacts {
  const belong = ccStatementLineBelongsToCreditCardGroup(statementLineId);
  if (!belong.ok || belong.account_id == null) {
    throw new InputError("statement line not in credit card group");
  }
  const purchaseKey = resolveCcExpensePurchaseKey(statementLineId);
  const plastic = db
    .prepare(
      `SELECT l.origin_card_last4 AS origin, s.card_last4 AS card FROM cc_statement_lines l
       JOIN cc_statements s ON s.id = l.statement_id WHERE l.id = ?`
    )
    .get(statementLineId) as { origin: string | null; card: string | null } | undefined;
  return {
    source: "cc",
    accountId: belong.account_id,
    merchantKey: normalizeCcExpenseMerchantKey(belong.merchant),
    purchaseKey,
    siblingPurchaseKeys: [],
    lineCategoryRowIds: listStatementLineIdsForPurchaseKey(statementLineId, purchaseKey),
    marksDeclinedAuto: !isInstallmentContractKind(expenseKeyKind(purchaseKey)),
    clearsDeclinedAuto: true,
    ownCategoryOnly: isAdditionalCardExpenseLine(plastic?.origin ?? null, plastic?.card ?? null),
  };
}

/** What a category change needs to know of its line (`expenseAssignmentWrites.ts` `ExpenseCategoryTarget`). */
export type ExpenseCategoryTargetFacts = {
  source: "cc" | "checking";
  accountId: number;
  merchantKey: string;
  purchaseKey: string;
  siblingPurchaseKeys: readonly string[];
  lineCategoryRowIds: readonly number[];
  /** Clearing the category records that the user declined the automatic one. */
  marksDeclinedAuto: boolean;
  /** Setting a category drops that record. */
  clearsDeclinedAuto: boolean;
  /**
   * The line's category is always its own («Único»), never a rule: an additional cardholder's
   * charge says nothing about where the user files that merchant.
   */
  ownCategoryOnly?: boolean;
};
