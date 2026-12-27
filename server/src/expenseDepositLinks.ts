import { getFlowCategory } from "./flows/flowCategories.js";
import { flowIdForKey } from "./flows/flowIdentity.js";
import { dayWithinWindow } from "nw-tracker-contracts";
import { pairOnlyWay } from "./matching/onlyWay.js";
import { MATCH_WINDOWS } from "./matching/windows.js";
import { lenderMerchantPatterns, lenderMerchantPatternsOfLoan } from "./accountRoles.js";
import { accountBucketKindSlug } from "./accountBucket.js";
import { depositsTheirMailDecides } from "./brokerMailTransfers.js";
import { clearAutoCapitalFees, prepaymentTiedFlowIds, syncLoanCapitalLinks, type CapitalPlan } from "./loanCapitalPayments.js";
import { settleLoanCapitalConditions } from "./loanCapitalConditions.js";
import { settleLoanFieldConditions } from "./loanFieldConditions.js";
import { settleMortgageLenderConditions } from "./mortgageLenderConditions.js";
import { planMortgageReceiptCharges, settleMortgageReceiptConditions, storeMortgageReceiptCharges, type ReceiptChargePlan } from "./mortgageReceiptCharges.js";
import { isRefusedCuotaLine, linkedLoanOfPurchaseKey, syncLoanCuotaLinks } from "./loanCuotaLinks.js";
import { dashboardBucketForAssetGroupSlug } from "./assetGroupTree.js";
import {
  type ParsedDepositMatchSegment,
} from "./ccExpenseDepositMatchNotes.js";
import {
  BILLS_CC_EXPENSE_SLUG,
  DEPOSITS_CC_EXPENSE_SLUG,
  REAL_ESTATE_AMORTIZATION_CC_EXPENSE_SLUG,
  normalizeCcExpenseMerchantKey,
} from "./ccExpenseCategories.js";
import { db } from "./db.js";
import { isHomeCurrency } from "./displayUnits.js";
import { withoutChurn } from "./rederivation.js";
import { settleAmbiguousMortgageCuotaConditions } from "./mortgageCuotaConditions.js";
import { EXPENSE_KEY_PREFIXES, expenseKeySql, type CheckingPortion } from "./expenseKeys.js";
import {
  loadDepositMatchCandidates,
  type DepositMatchCandidate,
} from "./checkingCartolaLoaders.js";
import { listMovementBalanceCashAccountIds } from "./movementBalanceCashAccounts.js";
import { listOutsideDeposits, savingsDepositOf } from "./outsideDeposits.js";
import {
  MOVEMENT_AMOUNT_COLUMNS_SQL,
  MOVEMENT_CLP_LEG_SQL,
  movementClpLegOrZero,
  requireMovementClp,
  type MovementAmountFields,
} from "./movementAmounts.js";
import {
  assertDeptoLoanPaymentCurrencies,
  loanPaymentRowForMovementId,
  isDeptoPieCuota,
  type DeptoMortgageSheetRow,
} from "./deptoDividendosLedger.js";
import { loadAllDeptoLedgers } from "./deptoLedgerFromMovements.js";
import type { ExpenseDepositLinkDto, ExpenseDepositLinkSource, FlowCcExpenseLineRow } from "./expenseLineTypes.js";

export type { ExpenseDepositLinkDto, ExpenseDepositLinkSource };
import { claimDebit, debitCanFund, handLinkExists } from "./flows/debitClaims.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import { keyTarget, TARGET_WHERE, targetParams } from "./flows/flowKeyedAssignments.js";
import { EXPENSE_DEPOSIT_LINKS_SQL } from "./flows/flowLinks.js";

export { BILLS_CC_EXPENSE_SLUG, REAL_ESTATE_AMORTIZATION_CC_EXPENSE_SLUG };


export type ExpenseDepositLinkRow = {
  account_id: number;
  purchase_key: string;
  deposit_movement_id: number;
  payment_clp: number;
  amortization_clp: number;
  depto_cuota: string | null;
  depto_occurred_on: string | null;
  link_source: ExpenseDepositLinkSource;
  /** The linked mortgage payment's parts (`EXPENSE_DEPOSIT_LINKS_SQL`); null or absent on any other deposit. */
  parts_amortization_clp?: number | null;
  parts_carrying_clp?: number | null;
};


export type GastosLineForExpenseDepositLink = Pick<
  FlowCcExpenseLineRow,
  | "source"
  | "account_id"
  | "purchase_key"
  | "category_slug"
  | "amount_clp"
  | "amount_usd"
  | "purchase_notes"
  | "merchant"
  | "purchase_on"
  | "occurred_on"
  | "deposit_match"
>;

export function carryingClpForExpenseDepositLink(link: {
  payment_clp: number;
  amortization_clp: number;
}): number {
  const carrying = Math.round(link.payment_clp) - Math.round(link.amortization_clp);
  if (carrying < 0) {
    throw new Error(
      `expense deposit link carrying < 0: payment ${link.payment_clp} amort ${link.amortization_clp}`
    );
  }
  return carrying;
}

/**
 * A link to a mortgage payment splits the card line by the payment's PARTS — amortization =
 * principal + extra principal, carrying = interest + insurances (F20 «Parts»; the ledger's statement
 * of the dividendo, the same figures the real-estate page shows). Whatever the card paid above the
 * parts (the lender re-processed a cuota; its own row short of its total) is neither: it stays
 * out of both and is a declared difference (`accepted_differences`), never silently absorbed. Any
 * other deposit's carrying is the payment less the amortization, as before.
 */
export function expenseDepositLinkDto(row: ExpenseDepositLinkRow): ExpenseDepositLinkDto {
  const carrying =
    row.parts_carrying_clp != null ? row.parts_carrying_clp : carryingClpForExpenseDepositLink(row);
  return {
    deposit_movement_id: row.deposit_movement_id,
    payment_clp: row.payment_clp,
    amortization_clp: row.parts_amortization_clp ?? row.amortization_clp,
    carrying_clp: carrying,
    depto_cuota: row.depto_cuota,
    depto_occurred_on: row.depto_occurred_on,
    link_source: row.link_source,
  };
}

export function hasSplittableMortgageExpenseDepositLink(
  link: ExpenseDepositLinkDto | undefined
): link is ExpenseDepositLinkDto {
  return (
    link != null &&
    link.amortization_clp > 0 &&
    link.carrying_clp > 0 &&
    link.carrying_clp < link.payment_clp
  );
}

/**
 * The mortgage dividendo a line paid, when its deposit link splits it into carrying and
 * amortización (`hasSplittableMortgageExpenseDepositLink`): the one probe the gastos aggregation,
 * the flows overview, the carrying events and the financing projection read.
 */
export function splittableMortgageLinkOf(
  line: Pick<FlowCcExpenseLineRow, "expense_deposit_links">
): ExpenseDepositLinkDto | null {
  const link = line.expense_deposit_links?.find((l) => l.depto_cuota != null);
  return hasSplittableMortgageExpenseDepositLink(link) ? link : null;
}

/** True when `merchant` names loan `loanAccountId`'s lender (one of its own `lender_pattern` rows). */
export function isLoanLenderMerchant(merchant: string | null | undefined, loanAccountId: number): boolean {
  const key = normalizeCcExpenseMerchantKey(merchant ?? "");
  if (!key) return false;
  return lenderMerchantPatternsOfLoan(loanAccountId).some((words) => words.every((w) => key.includes(w)));
}

/**
 * A SQL prefilter (`UPPER(<column>) LIKE …` alternatives) that is a superset of
 * {@link isLoanLenderMerchant} over every loan: each pattern's first word. Never matches when no loan has a
 * lender pattern.
 */
export function mortgageLenderMerchantSqlPrefilter(column: string): { sql: string; params: string[] } {
  const firsts = [...new Set(lenderMerchantPatterns().map((w) => w[0]!).filter(Boolean))];
  if (firsts.length === 0) return { sql: "0", params: [] };
  return { sql: `(${firsts.map(() => `UPPER(${column}) LIKE ?`).join(" OR ")})`, params: firsts.map((w) => `%${w}%`) };
}

export function isRegularMortgageCuotaSheetRow(row: DeptoMortgageSheetRow): boolean {
  // The link that splits a bank line into saving and cost stores pesos (`flow_links`): a cuota
  // charged in another currency is not paired with its bank line, which stays a whole expense.
  if (!isHomeCurrency(row.payment_currency)) return false;
  const cuota = String(row.cuota).trim();
  if (!cuota || /^prepago\b/i.test(cuota) || /^pie\b/i.test(cuota)) return false;
  const amort =
    Math.round(row.amortizacion_clp ?? 0) + Math.round(row.amortizacion_ext_clp ?? 0);
  return amort > 0 && Math.round(row.pago_clp) > 0;
}

export function amortizationClpFromSheetRow(row: DeptoMortgageSheetRow): number {
  const amort =
    Math.round(row.amortizacion_clp ?? 0) + Math.round(row.amortizacion_ext_clp ?? 0);
  if (amort <= 0) {
    throw new Error(`depto sheet cuota ${row.cuota} has no amortization`);
  }
  return amort;
}

function purchaseDateForGastosLine(line: GastosLineForExpenseDepositLink): string {
  return String(line.purchase_on ?? line.occurred_on ?? "").trim();
}

function listRealEstatePropertyAccountIds(): number[] {
  const rows = db
    .prepare(
      `SELECT a.id, g.slug AS bucket_slug
       FROM accounts a
       JOIN asset_groups g ON g.id = a.asset_group_id
       WHERE COALESCE(a.exclude_from_group_totals, 0) = 0`
    )
    .all() as { id: number; bucket_slug: string }[];
  return rows
    .filter((r) => {
      if (dashboardBucketForAssetGroupSlug(r.bucket_slug) !== "real_estate") return false;
      return accountBucketKindSlug(r.bucket_slug) === "property";
    })
    .map((r) => r.id);
}

function depositAccountDashboardGroup(accountId: number): string | null {
  const row = db
    .prepare(
      `SELECT g.slug AS bucket_slug
       FROM accounts a
       JOIN asset_groups g ON g.id = a.asset_group_id
       WHERE a.id = ?`
    )
    .get(accountId) as { bucket_slug: string } | undefined;
  if (!row) return null;
  return dashboardBucketForAssetGroupSlug(row.bucket_slug);
}

/** Several deposit movements fit one segment (same account, day and pesos): none of them can be named. */
class AmbiguousDepositMovementError extends Error {}

type DepositMovementRow = MovementAmountFields & {
  id: number;
  note: string | null;
  occurred_on: string;
};

function findDepositMovement(
  accountId: number,
  occurredOn: string,
  amountClp: number
): DepositMovementRow | null {
  const want = Math.round(amountClp);
  const rows = db
    .prepare(
      `SELECT id, note, ${MOVEMENT_AMOUNT_COLUMNS_SQL}, occurred_on
       FROM movements
       WHERE account_id = ? AND occurred_on = ? AND ${MOVEMENT_CLP_LEG_SQL} > 0
       ORDER BY id`
    )
    .all(accountId, occurredOn) as DepositMovementRow[];

  // The query kept single-leg rows with a positive peso leg: each is a peso movement.
  const exact = rows.filter((r) => Math.round(requireMovementClp(r, "deposit movement of an expense link")) === want);
  if (exact.length === 0) return null;
  if (exact.length === 1) return exact[0]!;

  const deptoRows = exact.filter((r) => loanPaymentRowForMovementId(r.id) != null);
  if (deptoRows.length === 1) return deptoRows[0]!;
  if (deptoRows.length > 1) {
    throw new AmbiguousDepositMovementError(
      `ambiguous depto deposit movements for account ${accountId} ${occurredOn} ${want}`
    );
  }
  throw new AmbiguousDepositMovementError(
    `ambiguous deposit movements for expense deposit link: account ${accountId} ${occurredOn} ${want}`
  );
}

/**
 * The deposit movement an auto-match segment names. A segment carrying the movement id (the
 * matcher claims each deposit movement on its own, so twin deposits — same account, day and pesos —
 * go to different outflows) resolves to that row; it must still be a deposit of the segment's
 * account, day and pesos, or the segment names nothing (a note saved with a since-changed row).
 * Notes written before the id was carried resolve by account, day and pesos, as they always did.
 */
function findDepositMovementForSegment(segment: ParsedDepositMatchSegment): DepositMovementRow | null {
  if (segment.movement_id == null) {
    return findDepositMovement(segment.account_id, segment.occurred_on, segment.amount_clp);
  }
  const row = db
    .prepare(
      `SELECT id, account_id, note, ${MOVEMENT_AMOUNT_COLUMNS_SQL}, occurred_on
       FROM movements WHERE id = ?`
    )
    .get(segment.movement_id) as (DepositMovementRow & { account_id: number | null }) | undefined;
  if (row == null) return null;
  if (row.account_id !== segment.account_id || row.occurred_on !== segment.occurred_on) return null;
  const clp = Math.round(movementClpLegOrZero(row));
  if (clp <= 0 || clp !== Math.round(segment.amount_clp)) return null;
  return row;
}

function findPropertyDepositForSheetRow(
  sheet: DeptoMortgageSheetRow,
  propertyAccountId: number
): (DepositMovementRow & { account_id: number }) | null {
  const sheetPago = Math.round(sheet.pago_clp);
  let match: (DepositMovementRow & { account_id: number }) | null = null;

  // The ledger's own property only: another property's cuota of the same day and pesos is not this one.
  for (const accountId of listRealEstatePropertyAccountIds().filter((id) => id === propertyAccountId)) {
    const movement = findDepositMovement(accountId, sheet.occurred_on, sheetPago);
    if (movement == null) continue;
    const payment = loanPaymentRowForMovementId(movement.id);
    if (payment != null && payment.cuota !== sheet.cuota) continue;
    if (payment != null && isDeptoPieCuota(payment.cuota)) continue;

    const candidate = { ...movement, account_id: accountId };
    if (match != null) {
      throw new Error(
        `ambiguous property deposit for depto cuota ${sheet.cuota} on ${sheet.occurred_on}`
      );
    }
    match = candidate;
  }
  return match;
}

/** Whether bank line `line` is of exactly cuota `sheet`'s pesos, within its window. */
function lineFitsMortgageSheetRow(line: GastosLineForExpenseDepositLink, sheet: DeptoMortgageSheetRow): boolean {
  if (line.source !== "cc" && line.source !== "checking") return false;
  if (line.amount_clp <= 0) return false;
  // The bank movement is the peso amount the lender states, so no tolerance.
  if (Math.round(line.amount_clp) !== Math.round(sheet.pago_clp)) return false;
  const purchaseDate = purchaseDateForGastosLine(line);
  if (!purchaseDate) return false;
  return dayWithinWindow(sheet.occurred_on, purchaseDate, MATCH_WINDOWS.mortgage_cuota_stored_link);
}

/**
 * The bank lines that can have paid ledger cuota `sheet` of loan `loanAccountId`, earliest first:
 * the lines of exactly its pesos within the window that no other cuota holds (`usedPurchaseKeys`).
 * The lines tied to the loan (`loan_cuota_links`), whatever account paid them; when none is tied,
 * the card lines tied to no loan, as before the links existed. A line tied to another loan, or one
 * a person untied, never is one. One candidate is the line; several are for the pairing to decide
 * ({@link planMortgageCuotaPairs}).
 */
export function mortgageCuotaLineCandidates(
  lines: readonly GastosLineForExpenseDepositLink[],
  sheet: DeptoMortgageSheetRow,
  usedPurchaseKeys: ReadonlySet<string>,
  loanAccountId: number | null = null
): GastosLineForExpenseDepositLink[] {
  const inWindow = lines.filter((line) => !usedPurchaseKeys.has(line.purchase_key) && lineFitsMortgageSheetRow(line, sheet));
  const withLoan = inWindow.map((line) => ({ line, loan: linkedLoanOfPurchaseKey(line.purchase_key) }));
  const tied = withLoan.filter((c) => loanAccountId != null && c.loan === loanAccountId).map((c) => c.line);
  const candidates =
    tied.length > 0 ? tied : withLoan.filter((c) => c.loan == null && c.line.source === "cc" && !isRefusedCuotaLine(c.line.purchase_key)).map((c) => c.line);
  return [...candidates].sort(
    (x, y) => purchaseDateForGastosLine(x).localeCompare(purchaseDateForGastosLine(y)) || x.purchase_key.localeCompare(y.purchase_key)
  );
}

function resolveAmortizationForDepositMovement(
  movement: DepositMovementRow,
  sheetRow?: DeptoMortgageSheetRow
): { amortization_clp: number; depto_cuota: string | null; depto_occurred_on: string } | null {
  const payment = loanPaymentRowForMovementId(movement.id);
  if (payment != null && isDeptoPieCuota(payment.cuota)) return null;

  if (sheetRow != null) {
    const amort = amortizationClpFromSheetRow(sheetRow);
    const paymentRef = Math.max(Math.round(movementClpLegOrZero(movement)), Math.round(sheetRow.pago_clp));
    if (amort > paymentRef) {
      throw new Error(
        `depto cuota ${sheetRow.cuota} amortization ${amort} exceeds payment ${paymentRef}`
      );
    }
    return {
      amortization_clp: amort,
      depto_cuota: sheetRow.cuota,
      depto_occurred_on: sheetRow.occurred_on,
    };
  }

  if (payment != null) {
    assertDeptoLoanPaymentCurrencies(payment);
    const fromRow =
      Math.round(payment.principal ?? 0) + Math.round(payment.extra_principal ?? 0);
    if (fromRow > 0) {
      const paymentRef = Math.round(movementClpLegOrZero(movement));
      if (fromRow > paymentRef) {
        throw new Error(
          `depto movement ${movement.id} amortization ${fromRow} exceeds payment ${paymentRef}`
        );
      }
      return {
        amortization_clp: fromRow,
        depto_cuota: payment.cuota,
        depto_occurred_on: movement.occurred_on,
      };
    }
  }
  return null;
}

function resolveAmortizationForSegment(
  segment: ParsedDepositMatchSegment
): {
  amortization_clp: number;
  depto_cuota: string | null;
  depto_occurred_on: string;
  movement_id: number;
} | null {
  const movement = findDepositMovementForSegment(segment);
  if (movement == null) return null;
  const amort = resolveAmortizationForDepositMovement(movement);
  if (amort == null) return null;

  return {
    ...amort,
    movement_id: movement.id,
  };
}

export function loadExpenseDepositLinksMap(): Map<string, ExpenseDepositLinkRow[]> {
  const rows = db
    .prepare(
      `SELECT account_id, purchase_key, deposit_movement_id, payment_clp, amortization_clp,
              depto_cuota, depto_occurred_on, link_source, parts_amortization_clp, parts_carrying_clp
       FROM ${EXPENSE_DEPOSIT_LINKS_SQL} WHERE purchase_key IS NOT NULL ORDER BY link_order`
    )
    .all() as ExpenseDepositLinkRow[];
  const out = new Map<string, ExpenseDepositLinkRow[]>();
  for (const row of rows) {
    const arr = out.get(row.purchase_key);
    if (arr) arr.push(row);
    else out.set(row.purchase_key, [row]);
  }
  return out;
}

const LINK_SOURCE_PRIORITY: Record<ExpenseDepositLinkSource, number> = {
  manual: 3,
  auto: 2,
};

/** Best (highest-priority) link source per deposit movement id — manual > auto. */
export function loadBestLinkSourceByMovementId(): Map<number, ExpenseDepositLinkSource> {
  const rows = db
    .prepare(`SELECT deposit_movement_id, link_source FROM ${EXPENSE_DEPOSIT_LINKS_SQL} ORDER BY link_order`)
    .all() as { deposit_movement_id: number; link_source: ExpenseDepositLinkSource }[];
  const out = new Map<number, ExpenseDepositLinkSource>();
  for (const row of rows) {
    const prev = out.get(row.deposit_movement_id);
    if (!prev || LINK_SOURCE_PRIORITY[row.link_source] > LINK_SOURCE_PRIORITY[prev]) {
      out.set(row.deposit_movement_id, row.link_source);
    }
  }
  return out;
}

/**
 * A purchase's link to the deposit it funded: a `funded_deposit` link from the purchase's flow to
 * the deposit's flow (migration 285; the claim is the deposit's flow, bug 8). A lower-priority
 * source never replaces a higher one; an equal or higher one rewrites the figures in place.
 */
function upsertExpenseDepositLink(row: ExpenseDepositLinkRow): void {
  const at = keyTarget(row.purchase_key, true);
  const counterpart = movementFlowId(row.deposit_movement_id);
  const existing = db
    .prepare(
      `SELECT rowid AS link_rowid, link_source FROM flow_links
       WHERE kind = 'funded_deposit' AND ${TARGET_WHERE} AND counterpart_flow_id = ?`
    )
    .get(...targetParams(at), counterpart) as { link_rowid: number; link_source: ExpenseDepositLinkSource } | undefined;
  if (existing && LINK_SOURCE_PRIORITY[existing.link_source] > LINK_SOURCE_PRIORITY[row.link_source]) {
    return;
  }
  claimDebit({ ...at, counterpartFlowId: counterpart, paymentClp: row.payment_clp, source: row.link_source });
  const figures = [
    row.account_id,
    row.payment_clp,
    row.amortization_clp,
    row.depto_cuota,
    row.depto_occurred_on,
    row.link_source,
  ] as const;
  if (existing) {
    db.prepare(
      `UPDATE flow_links SET account_id = ?, payment_clp = ?, amortization_clp = ?, depto_cuota = ?,
         depto_occurred_on = ?, link_source = ?
       WHERE rowid = ?`
    ).run(...figures, existing.link_rowid);
    return;
  }
  db.prepare(
    `INSERT INTO flow_links (flow_id, portion, piece_seq, kind, counterpart_flow_id, account_id, payment_clp,
       amortization_clp, depto_cuota, depto_occurred_on, link_source)
     VALUES (?, ?, ?, 'funded_deposit', ?, ?, ?, ?, ?, ?, ?)`
  ).run(...targetParams(at), counterpart, ...figures);
}

/**
 * Writes a link the app worked out, unless a person already linked its debit to that deposit (on either portion), the
 * deposits linked to the debit leave it too few pesos, or its deposit is one a person said someone else paid in: the
 * matcher is offered none, but a segment that names no row resolves by account, day and pesos, and may land on it.
 */
function linkIfDebitAllows(row: ExpenseDepositLinkRow): boolean {
  if (savingsDepositOf(row.deposit_movement_id)?.funding === "outside") return false;
  const claim = { ...keyTarget(row.purchase_key, true), counterpartFlowId: movementFlowId(row.deposit_movement_id), paymentClp: row.payment_clp };
  if (handLinkExists(claim.flowId, claim.counterpartFlowId) || !debitCanFund(claim)) return false;
  upsertExpenseDepositLink(row);
  return true;
}

/** Whether a deposit link is on file under one of a purchase's keys, or under the own key of one of its card lines. */
export function anyDepositLinkOnPurchase(purchaseKeys: readonly string[], statementLineIds: readonly number[]): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM ${EXPENSE_DEPOSIT_LINKS_SQL} edl
         WHERE edl.purchase_key IN (SELECT value FROM json_each(@keys))
            OR edl.purchase_key IN (
              SELECT @prefix || csl.parser_row_id FROM cc_statement_lines csl
              WHERE csl.id IN (SELECT value FROM json_each(@lineIds)))
         LIMIT 1`
      )
      .get({
        keys: JSON.stringify(purchaseKeys),
        lineIds: JSON.stringify(statementLineIds),
        prefix: EXPENSE_KEY_PREFIXES.line_pr,
      }) != null
  );
}

/**
 * Whether a card purchase, however it is billed (one charge or cuotas), has a deposit link or could
 * get one. A card line pairs only with a mortgage cuota of exactly its pesos, and no line of a
 * purchase is above its largest amount: one under the smallest mortgage payment pairs with nothing.
 */
export function cardPurchaseMayPairWithDeposit(purchase: { flowId: number; amounts: readonly number[]; currency: string }): boolean {
  if (!isHomeCurrency(purchase.currency)) return true;
  if (db.prepare(`SELECT 1 FROM flow_links WHERE kind = 'funded_deposit' AND flow_id = ? LIMIT 1`).get(purchase.flowId) != null) return true;
  const largest = Math.round(Math.max(...purchase.amounts));
  return loadAllDeptoLedgers().some(({ rows }) =>
    rows.some((sheet) => isRegularMortgageCuotaSheetRow(sheet) && Math.round(sheet.pago_clp) <= largest)
  );
}

function clearAutoExpenseDepositLinks(): void {
  db.prepare(`DELETE FROM flow_links WHERE kind = 'funded_deposit' AND link_source = 'auto'`).run();
}

/** A regular cuota with the property deposit that records it. */
type CuotaToPair = {
  loanAccountId: number;
  sheet: DeptoMortgageSheetRow;
  deposit: DepositMovementRow & { account_id: number };
};

/** A cuota several bank lines fit equally: nothing pairs it until a person says which one paid it. */
export type AmbiguousMortgageCuota = {
  loan_account_id: number;
  cuota: string;
  occurred_on: string;
  lines: GastosLineForExpenseDepositLink[];
};

export type MortgageCuotaPairingPlan = {
  pairs: { cuota: CuotaToPair; line: GastosLineForExpenseDepositLink }[];
  ambiguous: AmbiguousMortgageCuota[];
};

const cuotaPairKey = (depositMovementId: number, cuota: string): string => `${depositMovementId}|${cuota}`;

/** The cuota pairs on file the sync made: (deposit movement, cuota) → the bank line's purchase key. */
function storedAutoCuotaPairs(): Map<string, string> {
  const rows = db
    .prepare(
      `SELECT purchase_key, deposit_movement_id, depto_cuota FROM ${EXPENSE_DEPOSIT_LINKS_SQL}
       WHERE link_source = 'auto' AND depto_cuota IS NOT NULL ORDER BY link_order`
    )
    .all() as { purchase_key: string; deposit_movement_id: number; depto_cuota: string }[];
  return new Map(rows.map((r) => [cuotaPairKey(r.deposit_movement_id, r.depto_cuota), r.purchase_key]));
}

/**
 * Which bank line paid each regular cuota, one to one: a line pairs with one cuota and a cuota with
 * one line. Pure: it reads the ledgers and the loan ties, and writes nothing.
 *
 * 1. **A pair on file stays** (`storedPairs`), while its line still fits its cuota: a line already
 *    paired is never a candidate for another cuota, and a new line never takes a paired cuota.
 * 2. The cuotas left take, in ledger order, their only candidate. With several candidates, a cuota
 *    takes the earliest one when at least as many unpaired cuotas of its loan fit all of them (two
 *    equal cuotas and two equal lines pair in date order).
 * 3. Otherwise more lines than cuotas fit, and nothing says which one paid: the cuota stays unpaired
 *    and is reported (`ambiguous`), until a tie or a «not a payment» leaves one candidate.
 */
export function planMortgageCuotaPairs(
  lines: readonly GastosLineForExpenseDepositLink[],
  storedPairs: ReadonlyMap<string, string>,
  heldPurchaseKeys: ReadonlySet<string>
): MortgageCuotaPairingPlan {
  const cuotas: CuotaToPair[] = [];
  for (const { propertyAccountId, loanAccountId, rows } of loadAllDeptoLedgers()) {
    // A ledger is a loan's: a property with no loan has no cuotas.
    if (loanAccountId == null) continue;
    for (const sheet of rows) {
      if (!isRegularMortgageCuotaSheetRow(sheet)) continue;
      const deposit = findPropertyDepositForSheetRow(sheet, propertyAccountId);
      if (deposit != null) cuotas.push({ loanAccountId, sheet, deposit });
    }
  }
  const used = new Set(heldPurchaseKeys);
  const lineOf = new Map<CuotaToPair, GastosLineForExpenseDepositLink>();
  const byKey = new Map(lines.map((l) => [l.purchase_key, l]));
  for (const cuota of cuotas) {
    const key = storedPairs.get(cuotaPairKey(cuota.deposit.id, cuota.sheet.cuota));
    const line = key == null ? undefined : byKey.get(key);
    if (line == null || used.has(line.purchase_key)) continue;
    const loan = linkedLoanOfPurchaseKey(line.purchase_key);
    const stillTheLoans = loan === cuota.loanAccountId || (loan == null && line.source === "cc" && !isRefusedCuotaLine(line.purchase_key));
    if (!stillTheLoans || !lineFitsMortgageSheetRow(line, cuota.sheet)) continue;
    lineOf.set(cuota, line);
    used.add(line.purchase_key);
  }
  let ambiguous: AmbiguousMortgageCuota[] = [];
  // A line a later cuota takes can leave an earlier one a single candidate, so the pass repeats until it pairs none.
  for (let paired = true; paired; ) {
    paired = false;
    ambiguous = [];
    for (const cuota of cuotas) {
      if (lineOf.has(cuota)) continue;
      const candidates = mortgageCuotaLineCandidates(lines, cuota.sheet, used, cuota.loanAccountId);
      const first = candidates[0];
      if (first == null) continue;
      if (candidates.length > 1) {
        const rivals = cuotas.filter(
          (c) => !lineOf.has(c) && c.loanAccountId === cuota.loanAccountId && candidates.every((l) => lineFitsMortgageSheetRow(l, c.sheet))
        );
        if (candidates.length > rivals.length) {
          ambiguous.push({ loan_account_id: cuota.loanAccountId, cuota: cuota.sheet.cuota, occurred_on: cuota.sheet.occurred_on, lines: candidates });
          continue;
        }
      }
      lineOf.set(cuota, first);
      used.add(first.purchase_key);
      paired = true;
    }
  }
  const pairs = cuotas.flatMap((cuota) => {
    const line = lineOf.get(cuota);
    return line == null ? [] : [{ cuota, line }];
  });
  return { pairs, ambiguous };
}

/** The keys of the purchases a person linked, under either portion: the link is about the debit, whichever part it was filed on. */
function manualDepositLinkKeys(): Set<string> {
  const key = (portion: CheckingPortion) => expenseKeySql("f.legacy_key", `'${portion}'`, "NULLIF(l.piece_seq, -1)");
  const linked = `FROM flow_links l JOIN flows f ON f.id = l.flow_id WHERE l.kind = 'funded_deposit' AND l.link_source = 'manual' AND f.legacy_key IS NOT NULL`;
  return new Set(db.prepare(`SELECT ${key("gastos")} ${linked} UNION SELECT ${key("deposit")} ${linked}`).pluck().all() as string[]);
}

/**
 * Writes the `funded_deposit` link of every planned pair whose cuota has a carrying cost (the link
 * is what the Expenses page splits the dividendo by), and returns the links with the cuotas left
 * for a person. `storedPairs`: the pairs on file before the sync cleared its own links.
 */
export function syncMortgageExpenseDepositLinksFromSheet(
  lines: readonly GastosLineForExpenseDepositLink[],
  storedPairs: ReadonlyMap<string, string> = new Map()
): { created: ExpenseDepositLinkRow[]; ambiguous: AmbiguousMortgageCuota[] } {
  const plan = planMortgageCuotaPairs(lines, storedPairs, manualDepositLinkKeys());
  const created: ExpenseDepositLinkRow[] = [];
  for (const { cuota, line } of plan.pairs) {
    const amortization = amortizationClpFromSheetRow(cuota.sheet);
    const paymentClp = Math.round(line.amount_clp);
    if (amortization >= paymentClp) continue;
    if (carryingClpForExpenseDepositLink({ payment_clp: paymentClp, amortization_clp: amortization }) <= 0) continue;
    const link: ExpenseDepositLinkRow = {
      account_id: line.account_id,
      purchase_key: line.purchase_key,
      deposit_movement_id: cuota.deposit.id,
      payment_clp: paymentClp,
      amortization_clp: amortization,
      depto_cuota: cuota.sheet.cuota,
      depto_occurred_on: cuota.sheet.occurred_on,
      link_source: "auto",
    };
    if (linkIfDebitAllows(link)) created.push(link);
  }
  return { created, ambiguous: plan.ambiguous };
}

/**
 * The cuotas of loan `loanAccountId` that several bank lines fit, as the pairs on file leave them:
 * what its page asks a person to settle.
 */
export function ambiguousMortgageCuotasOfLoan(
  loanAccountId: number,
  lines: readonly GastosLineForExpenseDepositLink[]
): AmbiguousMortgageCuota[] {
  return planMortgageCuotaPairs(lines, storedAutoCuotaPairs(), manualDepositLinkKeys()).ambiguous.filter((a) => a.loan_account_id === loanAccountId);
}

/** Whether a person said the line of `purchaseKey` is not that deposit (`movement_mirror_pair_rejections`). */
function pairRefused(purchaseKey: string, depositMovementId: number): boolean {
  const flowId = flowIdForKey(purchaseKey);
  if (flowId == null) return false;
  return (
    db
      .prepare(`SELECT 1 FROM movement_mirror_pair_rejections r JOIN movements o ON o.id = r.out_movement_id WHERE r.in_movement_id = ? AND o.flow_id = ?`)
      .get(depositMovementId, flowId) !== undefined
  );
}

/** `elsewhere`: the deposits another pass decides ({@link depositsTheirMailDecides}). */
export function tryAutoLinkExpenseDepositLine(
  line: {
    account_id: number;
    purchase_key: string;
    category_slug: string;
    amount_clp: number;
    deposit_match?: readonly ParsedDepositMatchSegment[];
  },
  elsewhere: ReadonlySet<number> = new Set()
): ExpenseDepositLinkRow[] {
  if (line.category_slug !== DEPOSITS_CC_EXPENSE_SLUG) return [];
  if (line.amount_clp <= 0) return [];

  const segments = line.deposit_match ?? [];
  if (segments.length === 0) return [];

  const paymentClp = Math.round(line.amount_clp);
  const created: ExpenseDepositLinkRow[] = [];

  // Real-estate segment: amortization/carrying split (existing mortgage path).
  let realEstateSegment: ParsedDepositMatchSegment | null = null;
  for (const seg of segments) {
    if (depositAccountDashboardGroup(seg.account_id) !== "real_estate") continue;
    if (realEstateSegment != null) {
      throw new Error(
        `expense deposit auto-link: multiple real_estate segments for ${line.purchase_key}`
      );
    }
    realEstateSegment = seg;
  }
  if (realEstateSegment != null) {
    const resolved = resolveAmortizationForSegment(realEstateSegment);
    if (resolved != null) {
      const carrying = carryingClpForExpenseDepositLink({
        payment_clp: paymentClp,
        amortization_clp: resolved.amortization_clp,
      });
      if (carrying < paymentClp) {
        const link: ExpenseDepositLinkRow = {
          account_id: line.account_id,
          purchase_key: line.purchase_key,
          deposit_movement_id: resolved.movement_id,
          payment_clp: paymentClp,
          amortization_clp: resolved.amortization_clp,
          depto_cuota: resolved.depto_cuota,
          depto_occurred_on: resolved.depto_occurred_on,
          link_source: "auto",
        };
        if (linkIfDebitAllows(link)) created.push(link);
      }
    }
  }

  // Generic non-real_estate segments: full amount is capital (amortization = segment amount).
  // Multiple movements with the same amount on the same day (e.g. splittable pool) → skip;
  // we can't uniquely identify which movement to link.
  for (const seg of segments) {
    if (depositAccountDashboardGroup(seg.account_id) === "real_estate") continue;
    let movement: ReturnType<typeof findDepositMovement>;
    try {
      movement = findDepositMovementForSegment(seg);
    } catch (e) {
      // Only the ambiguity is skipped; any other failure is a data or code problem and surfaces.
      if (e instanceof AmbiguousDepositMovementError) continue;
      throw e;
    }
    if (movement == null || elsewhere.has(movement.id) || pairRefused(line.purchase_key, movement.id)) continue;
    const segAmt = Math.round(seg.amount_clp);
    const link: ExpenseDepositLinkRow = {
      account_id: line.account_id,
      purchase_key: line.purchase_key,
      deposit_movement_id: movement.id,
      payment_clp: segAmt,
      amortization_clp: segAmt,
      depto_cuota: null,
      depto_occurred_on: null,
      link_source: "auto",
    };
    if (linkIfDebitAllows(link)) created.push(link);
  }

  return created;
}

function assignBillsCategoryToMortgageLinkedLines(): void {
  db.prepare(
    `INSERT OR IGNORE INTO cc_expense_line_categories (statement_line_id, category_id)
     SELECT csl.id, cat.id
     FROM ${EXPENSE_DEPOSIT_LINKS_SQL} edl
     JOIN cc_statement_lines csl ON csl.parser_row_id = substr(edl.purchase_key, length(@prefix) + 1)
     JOIN cc_expense_categories cat ON cat.slug = @slug
     WHERE substr(edl.purchase_key, 1, length(@prefix)) = @prefix
       AND edl.depto_cuota IS NOT NULL`
  ).run({ prefix: EXPENSE_KEY_PREFIXES.line_pr, slug: BILLS_CC_EXPENSE_SLUG });
}

export type ManualDepositAssertion = {
  /** Checking account the outflow lives on. */
  account_id: number;
  purchase_key: string;
  occurred_on: string;
  merchant: string | null;
  amount_clp: number;
  /** Linked deposit movement when exactly one candidate exists (or a link already does). */
  deposit_movement_id: number | null;
  deposit_account_id: number | null;
  /** Distinct eligible deposit movements found under the relaxed constraints. */
  candidate_count: number;
};

function lineIsManualDepositAssertion(line: GastosLineForExpenseDepositLink): boolean {
  if (line.source !== "checking") return false;
  if (line.category_slug !== DEPOSITS_CC_EXPENSE_SLUG) return false;
  if (line.amount_clp <= 0) return false;
  // Auto-matched lines carry the matcher's `deposit_match` and are handled by
  // tryAutoLinkExpenseDepositLine — only unmatched (user-asserted) lines take this pass.
  if ((line.deposit_match?.length ?? 0) > 0) return false;
  // One the app filed (a loan's own payment) is nobody's word.
  return getFlowCategory(line.account_id, line.purchase_key)?.set_by !== "automatic";
}

/** Positive movement rows on `accountId`/`occurredOn` whose rounded amount matches `amountClp`. */
function listDepositMovementIdsAt(
  accountId: number,
  occurredOn: string,
  amountClp: number
): number[] {
  const want = Math.round(amountClp);
  const rows = db
    .prepare(
      `SELECT id, ${MOVEMENT_AMOUNT_COLUMNS_SQL} FROM movements
       WHERE account_id = ? AND occurred_on = ? AND ${MOVEMENT_CLP_LEG_SQL} > 0
       ORDER BY id`
    )
    .all(accountId, occurredOn) as ({ id: number } & MovementAmountFields)[];
  return rows.filter((r) => Math.round(requireMovementClp(r, "deposit movement of an expense link")) === want).map((r) => r.id);
}

/**
 * Classify every manually-asserted `deposits` checking outflow against the matcher's own deposit
 * candidate pool. Exactly one eligible deposit movement (same rounded amount, within
 * `MATCH_WINDOWS.manual_deposit_assertion.daysAfter` days, not linked elsewhere) → that movement is the
 * link target. Zero or several candidates, or a deposit another such line may have paid too → no guess; the
 * row is surfaced as asserted-unmatched.
 */
export function computeManualDepositAssertions(
  lines: readonly GastosLineForExpenseDepositLink[],
  depositCandidates?: readonly DepositMatchCandidate[]
): ManualDepositAssertion[] {
  const prepayments = prepaymentTiedFlowIds();
  const asserted = lines
    // A confirmed prepayment waits for its own ledger row, never for another account's deposit.
    .filter((l) => lineIsManualDepositAssertion(l) && !prepayments.has(flowIdForKey(l.purchase_key) ?? -1))
    .sort(
      (a, b) =>
        purchaseDateForGastosLine(a).localeCompare(purchaseDateForGastosLine(b)) ||
        a.purchase_key.localeCompare(b.purchase_key)
    );
  if (asserted.length === 0) return [];

  const checkingIds = new Set(listMovementBalanceCashAccountIds());
  // Reuse the matcher's candidate pool. Checking-bucket inflows (corriente↔vista legs) are not
  // deposits, and real_estate targets carry amortization semantics owned by the mortgage sync.
  const pool = (depositCandidates ?? loadDepositMatchCandidates()).filter(
    (d) => !checkingIds.has(d.account_id) && d.group_slug !== "real_estate"
  );

  // Existing durable links (auto from this sync's earlier passes + user-curated manual): a movement
  // linked to some other purchase is not claimable; a link on the asserted line itself resolves it.
  const linkRows = db
    .prepare(
      `SELECT purchase_key, debit_flow_id, deposit_movement_id, account_id FROM ${EXPENSE_DEPOSIT_LINKS_SQL}
       WHERE link_source IN ('auto', 'manual') ORDER BY link_order`
    )
    .all() as { purchase_key: string | null; debit_flow_id: number; deposit_movement_id: number; account_id: number }[];
  const movementsByPurchaseKey = new Map<string, number[]>();
  const movementsByDebit = new Map<number, number[]>();
  // Nor is a deposit someone else paid in, though a twin of its day and pesos may be, nor a broker's deposit its mail
  // decides: the category may be the matcher's own, and no assertion.
  const claimedMovementIds = new Set<number>([...listOutsideDeposits().map((d) => d.movement_id), ...depositsTheirMailDecides()]);
  for (const row of linkRows) {
    // A withdrawal's link to its bank credit is no purchase's, and its credit is claimed all the same.
    if (row.purchase_key == null) {
      claimedMovementIds.add(row.deposit_movement_id);
      continue;
    }
    const arr = movementsByPurchaseKey.get(row.purchase_key);
    if (arr) arr.push(row.deposit_movement_id);
    else movementsByPurchaseKey.set(row.purchase_key, [row.deposit_movement_id]);
    movementsByDebit.set(row.debit_flow_id, [...(movementsByDebit.get(row.debit_flow_id) ?? []), row.deposit_movement_id]);
    claimedMovementIds.add(row.deposit_movement_id);
  }

  const movementAccountStmt = db.prepare(`SELECT account_id FROM movements WHERE id = ?`);
  const takenElsewhere = (purchaseKey: string, paymentClp: number): number[] | undefined => {
    const at = keyTarget(purchaseKey, false);
    const linked = at == null ? undefined : movementsByDebit.get(at.flowId);
    // No flow has id 0: every link of the debit counts, none is the one asked about.
    return at == null || linked == null || debitCanFund({ ...at, counterpartFlowId: 0, paymentClp }) ? undefined : linked;
  };

  const out: ManualDepositAssertion[] = [];
  /** By place in `out`: the deposits a line with no link of its own may have paid, with their accounts. */
  const candidatesOf = new Map<number, ReadonlyMap<number, number>>();
  for (const line of asserted) {
    const base = {
      account_id: line.account_id,
      purchase_key: line.purchase_key,
      occurred_on: purchaseDateForGastosLine(line),
      merchant: line.merchant ?? null,
      amount_clp: Math.round(line.amount_clp),
    };

    // A link filed on the debit's other portion answers this line too when it leaves fewer pesos than the line has.
    const own = movementsByPurchaseKey.get(line.purchase_key) ?? takenElsewhere(line.purchase_key, base.amount_clp);
    if (own && own.length > 0) {
      const movementId = own[0]!;
      const acc = movementAccountStmt.get(movementId) as { account_id: number | null } | undefined;
      out.push({
        ...base,
        deposit_movement_id: movementId,
        deposit_account_id: acc?.account_id ?? null,
        candidate_count: own.length,
      });
      continue;
    }

    const candidateAccountByMovementId = new Map<number, number>();
    for (const d of pool) {
      if (Math.round(d.amount_clp) !== base.amount_clp) continue;
      if (!dayWithinWindow(base.occurred_on, d.occurred_on, MATCH_WINDOWS.manual_deposit_assertion)) continue;
      // Candidate events without a movement row (transfer legs, derived capital flows) are not
      // linkable deposit rows — they never show up in the reconciliation, so skip them here too.
      for (const movementId of listDepositMovementIdsAt(d.account_id, d.occurred_on, d.amount_clp)) {
        if (claimedMovementIds.has(movementId) || pairRefused(line.purchase_key, movementId)) continue;
        candidateAccountByMovementId.set(movementId, d.account_id);
      }
    }

    candidatesOf.set(out.length, candidateAccountByMovementId);
    out.push({ ...base, deposit_movement_id: null, deposit_account_id: null, candidate_count: candidateAccountByMovementId.size });
  }

  // Only what can be paired one way: a deposit two of these lines may have paid is neither's.
  const accountOfDeposit = new Map([...candidatesOf.values()].flatMap((c) => [...c]));
  const { pairs } = pairOnlyWay([...candidatesOf.keys()], {
    fits: (index) => [...(candidatesOf.get(index)?.keys() ?? [])],
    compareLefts: (a, b) => a - b,
    compareRights: (a, b) => a - b,
    decided: () => false,
  });
  for (const { left: index, right: movementId } of pairs) {
    const assertion = out[index];
    if (assertion == null) throw new Error(`deposit assertion ${index}: not listed`);
    assertion.deposit_movement_id = movementId;
    assertion.deposit_account_id = accountOfDeposit.get(movementId) ?? null;
  }
  return out;
}

function syncManualDepositAssertionLinks(
  lines: readonly GastosLineForExpenseDepositLink[]
): void {
  for (const assertion of computeManualDepositAssertions(lines)) {
    if (assertion.deposit_movement_id == null) continue;
    linkIfDebitAllows({
      account_id: assertion.account_id,
      purchase_key: assertion.purchase_key,
      deposit_movement_id: assertion.deposit_movement_id,
      payment_clp: assertion.amount_clp,
      amortization_clp: assertion.amount_clp,
      depto_cuota: null,
      depto_occurred_on: null,
      link_source: "auto",
    });
  }
}

/**
 * Rebuilt on every read of the expense lines; a rebuild that changes nothing writes nothing
 * (`withoutChurn`), so it reports no change to the caches. The cuota pairs are the exception to
 * «rebuilt»: one on file is kept as long as its line still fits ({@link planMortgageCuotaPairs}).
 * A cuota left for a person is a condition (`mortgageCuotaConditions.ts`), settled after the
 * savepoint: an unchanged rebuild is rolled back, and the condition must not go with it.
 */
export function syncExpenseDepositLinksFromGastosLines(
  lines: readonly GastosLineForExpenseDepositLink[]
): void {
  const { ambiguous, capital, receipts } = withoutChurn(
    ["flow_links", "flow_parts", "flow_categories", "cc_expense_line_categories", "loan_cuota_links", "mortgage_payment_receipts"],
    ["created_at"],
    () => syncExpenseDepositLinksFromGastosLinesChurning(lines)
  );
  settleAmbiguousMortgageCuotaConditions(ambiguous);
  settleLoanCapitalConditions(capital);
  settleMortgageReceiptConditions(receipts);
  settleMortgageLenderConditions();
  settleLoanFieldConditions();
}

function syncExpenseDepositLinksFromGastosLinesChurning(lines: readonly GastosLineForExpenseDepositLink[]): {
  ambiguous: AmbiguousMortgageCuota[];
  capital: CapitalPlan;
  receipts: ReceiptChargePlan;
} {
  const storedPairs = storedAutoCuotaPairs();
  clearAutoCapitalFees();
  clearAutoExpenseDepositLinks();
  // First: the cuota pairing below reads which loan each bank line is tied to.
  syncLoanCuotaLinks(lines);
  // Reads those ties and adds the ones a lender's receipt proves.
  const receipts = planMortgageReceiptCharges(lines);
  storeMortgageReceiptCharges(receipts);
  const { ambiguous } = syncMortgageExpenseDepositLinksFromSheet(lines, storedPairs);
  const elsewhere = depositsTheirMailDecides();
  for (const line of lines) {
    tryAutoLinkExpenseDepositLine(line, elsewhere);
  }
  // After the note-driven pass so an asserted line can never steal a deposit the matcher already
  // paired with its real outflow.
  syncManualDepositAssertionLinks(lines);
  assignBillsCategoryToMortgageLinkedLines();
  // Last: it takes only the debits no other pass explained.
  return { ambiguous, capital: syncLoanCapitalLinks(lines), receipts };
}

export function enrichFlowLinesWithExpenseDepositLinks<
  T extends Pick<FlowCcExpenseLineRow, "purchase_key">
>(lines: readonly T[]): (T & { expense_deposit_links?: ExpenseDepositLinkDto[] })[] {
  const links = loadExpenseDepositLinksMap();
  return lines.map((line) => {
    const rows = links.get(line.purchase_key);
    if (!rows || rows.length === 0) return line;
    return { ...line, expense_deposit_links: rows.map(expenseDepositLinkDto) };
  });
}

export function chartCategorySlugsForFlowsExpenses(
  categorySlugs: readonly string[]
): string[] {
  const out = new Set(categorySlugs);
  out.add(REAL_ESTATE_AMORTIZATION_CC_EXPENSE_SLUG);
  return [...out];
}

/** Chart stack only: principal renders below the x-axis as a negative bar segment. */
export function expenseDepositAmortizationChartAmount(amortizationClp: number): number {
  const amt = Math.round(amortizationClp);
  if (amt <= 0) return 0;
  return -amt;
}
