import { listBrokerNamedLines, type BrokerNamedLine } from "./brokerNamedLines.js";
import { minorAmountSql } from "./moneySql.js";
import { foreignCashToClpAt, isForeignCashAccount, isForeignCashAccountIn } from "./foreignCashAccounts.js";
import { addDaysIso, dayWithinWindow, daysBetweenIso, monthEndUtcYmd } from "nw-tracker-contracts";
import { openBankHistoryGaps } from "./bankHistoryGaps.js";
import { FLOW_KIND_OPENING_BALANCE } from "./movementFlowType.js";
import { listMirrorPairCandidates, MIRROR_PAIR_MAX_DAY_GAP, type MirrorPairCandidate } from "./movementMirrorPairs.js";
import { MONTH_PRECISION_ACCOUNT_KIND_SLUGS } from "./monthPrecisionAccountKinds.js";
import { transferBankEvidence } from "./transferBankEvidence.js";
import { pairOneToOne } from "./matching/pairing.js";
import { MATCH_WINDOWS } from "./matching/windows.js";
import { PAYROLL_FUNDED_KINDS, TERM_DEPOSIT_KIND } from "./accountProfile.js";
import { db } from "./db.js";
import { depositLinesOffered } from "./depositLineTies.js";
import { accountKindSlugForAccountId } from "./accountBucket.js";
import { CASH_FEE_FLOW_KIND, SAVINGS_EARNINGS_FLOW_KIND } from "./accountDeposits.js";
import {
  computeManualDepositAssertions,
  loadBestLinkSourceByMovementId,
} from "./expenseDepositLinks.js";
import { loadFinalizedCheckingGastosLinesReadOnly } from "./flowsExpenses.js";
import { depositFlowCategoryFromGroupSlug, listDepositFlowAccounts, type DepositFlowCategory } from "./flowsDeposits.js";
import { monthKeyFromYmd } from "./calendarMonth.js";
import { clpToUsdAtDate } from "./flowMoneyAtDate.js";
import {
  MOVEMENT_CLP_LEG_SQL,
  requireMovementClp,
  type MovementAmountFields,
} from "./movementAmounts.js";
import { HOME_CURRENCY, isHomeCurrency } from "./displayUnits.js";
import { convertFlowOrNull } from "./rates.js";

import { getCheckingCartolaImportedMonths } from "./checkingCartolaMonthSummary.js";
import { listMovementBalanceCashAccountIds } from "./movementBalanceCashAccounts.js";
import { flowLegsInUnit } from "./flowLegs.js";
import { loadF22RefundMovements } from "./f22Settlements.js";
import { loadBudaBufferAccountId, loadCryptoCoinAccountIdsFundedByBuda } from "./budaWallet.js";
import { movementIsStateContribution } from "./depositFlowKind.js";
import {
  netWorthCapitalLedgerOutflowPairKey,
} from "./flowsCheckingGastos.js";
import {
  depositEventMovementId,
  listCheckingRoleAccountIds,
  listForeignCheckingAccountIds,
  listForeignCheckingMovements,
  loadNetWorthCapitalReturnLedgerOutflows,
} from "./checkingCartolaLoaders.js";
import { outsideDepositState, savingsDepositsByMovement } from "./outsideDeposits.js";
import { listCashWithdrawals } from "./cashWithdrawals.js";
import { handReturnLinks } from "./handReturnLinks.js";
import { oneSidedOwnTransfers } from "./oneSidedOwnTransfers.js";
import { movementDescription } from "./bankRowFacts.js";
import { loadCapitalReturnClaimsAndOffers, type CashDepositChoices } from "./flowsCheckingInflows.js";
import type { CashDepositSearchPayload, OutsideDepositState } from "nw-tracker-contracts/dto/flows";
import { OPTION_UNITS_FLOW_KINDS } from "./optionFlowKinds.js";
import {
  clearFxConversionWarnings,
  takeFxConversionWarnings,
  type FxConversionWarning,
} from "./fxConversionWarnings.js";
import { compareSameDay } from "./sameDayOrder.js";

export type DepositReconciliationStatus =
  | "linked"
  | "resolved_tax_refund"
  | "resolved_outside_deposit"
  | "resolved_internal_transfer"
  | "unlinked_no_checking_source"
  | "unlinked_for_person"
  | "unlinked_checking_present";

export type DepositReconciliationRow = {
  movement_id: number;
  occurred_on: string;
  account_id: number;
  account_name: string;
  category: DepositFlowCategory;
  /** Legs the unit payload picks from (`flowLegsInUnit`): the pesos (the matching reads them) and the dollars. */
  amount_clp: number;
  amount_usd: number | null;
  /**
   * A deposit made in another currency than pesos: its own leg. The unit of that currency reads it
   * as is and any other unit converts it (never its pesos).
   */
  native?: { currency: string; amount: number };
  status: DepositReconciliationStatus;
  /** The bank lines that may have paid it, when nothing says which (`depositLineTies.ts`); else empty. */
  lines: ReturnCredit[];
  /** Whether a person may say, or said, that someone else paid it in (`outsideDeposits.ts`). */
  outside_deposit: OutsideDepositState;
};

const DEPOSIT_RECONCILIATION_STATUSES: readonly DepositReconciliationStatus[] = [
  "linked",
  "resolved_tax_refund",
  "resolved_outside_deposit",
  "resolved_internal_transfer",
  "unlinked_no_checking_source",
  "unlinked_for_person",
  "unlinked_checking_present",
];

// Negative deposits (redemptions): net-worth capital *leaving* a non-checking account and returning
// to checking. It is linked when the income filter matched it to a checking inflow, or when it is a transfer
// into checking the bank's documents hold (`transferBankEvidence.ts`): the bank's credit is that row.
// The three unlinked statuses of both lists say why (`unlinkedReader`).
export type DepositRedemptionStatus =
  | "linked"
  | "taken_in_cash"
  | "resolved_internal_transfer"
  | "unlinked_no_checking_source"
  | "unlinked_for_person"
  | "unlinked_checking_present";

/** A bank credit that may be, or a person said is, the money of an outgoing movement. */
export type ReturnCredit = {
  movement_id: number;
  occurred_on: string;
  account_id: number;
  account_name: string;
  /** What the bank printed. */
  description: string;
  amount_clp: number;
  amount_usd: number | null;
};

/** What a person may answer for an outgoing movement, and what they answered (`capitalReturnAnswers.ts`). */
export type ReturnAnswer<C> = {
  /** Each set of credits that may be its money; several credits are one wire in parts. */
  offers: C[][];
  /** The credits a person said are its money. */
  confirmed: C[];
};

/** The part of a withdrawal that was spent in cash, an expense line of its day. */
type CashSpent = { occurred_on: string; amount_clp: number; amount_usd: number | null };

/** What a person may say, and said, of a withdrawal taken in cash (`cashWithdrawals.ts`). */
type CashAnswer<C, S> = {
  /** The cash deposits near it that may be part of it, or another part; null when none can be said of this withdrawal. */
  cash_credits: C[] | null;
  /** A person said it was taken in cash. */
  taken_in_cash: boolean;
  /** Null when nobody said it was taken in cash, or all of it was deposited. */
  cash_spent: S | null;
};

/** A wire to a fund that funded no deposit on file, with the credits the bank may have sent it back as. */
export type SentBackWireRow = ReturnCredit & ReturnAnswer<ReturnCredit>;

export type DepositRedemptionRow = {
  movement_id: number;
  occurred_on: string;
  account_id: number;
  account_name: string;
  category: DepositFlowCategory;
  amount_clp: number;
  amount_usd: number | null;
  status: DepositRedemptionStatus;
  /** Every deposit the server accepts as part of it, listed when the person searches further; null with `cash_credits`. */
  cash_search: CashDepositChoices["search"] | null;
} & ReturnAnswer<ReturnCredit> &
  CashAnswer<ReturnCredit, CashSpent>;

// Checking outflows the user manually categorized as `deposits` — an assertion that a matching
// deposit exists even though the auto-matcher couldn't pair it. `linked` = the relaxed assertion
// pass found exactly one candidate (link written at gastos sync); `asserted_unmatched` = zero or
// several candidates — surfaced instead of guessed.
export type DepositManualAssertionStatus = "linked" | "asserted_unmatched";

export type DepositManualAssertionRow = {
  purchase_key: string;
  account_id: number;
  account_name: string;
  occurred_on: string;
  merchant: string | null;
  amount_clp: number;
  amount_usd: number | null;
  deposit_movement_id: number | null;
  deposit_account_id: number | null;
  deposit_account_name: string | null;
  candidate_count: number;
  status: DepositManualAssertionStatus;
};

const DEPOSIT_REDEMPTION_STATUSES: readonly DepositRedemptionStatus[] = [
  "linked",
  "taken_in_cash",
  "resolved_internal_transfer",
  "unlinked_no_checking_source",
  "unlinked_for_person",
  "unlinked_checking_present",
];

/**
 * A bank line that names a broker and has no movement of it (`brokerNamedLines.ts`): the page's side of the money
 * the lists above cannot show, since they start from the broker's rows. The amount is signed for the bank account.
 */
export type DepositBrokerLineRow = Omit<BrokerNamedLine, "waits_on" | "broker"> & {
  account_name: string;
  amount_usd: number | null;
};

/** A bank line that names an own account and has no other side on file (`oneSidedOwnTransfers.ts`), signed for its account. */
export type OwnTransferRow = ReturnCredit;

/** The classified rows, each with its legs; {@link buildDepositsReconciliationPayload} puts them in a unit. */
export type DepositReconciliationLedger = {
  rows: DepositReconciliationRow[];
  redemptions: DepositRedemptionRow[];
  manual_assertions: DepositManualAssertionRow[];
  broker_lines: DepositBrokerLineRow[];
  /** Newest first, answered or waiting. */
  sent_back_wires: SentBackWireRow[];
  own_transfers: OwnTransferRow[];
  fx_conversion_error: boolean;
  fx_conversion_warnings: FxConversionWarning[];
};

const NON_CAPITAL_FLOW_KINDS = new Set<string>([
  // What an account held before its first document — nobody deposited it.
  FLOW_KIND_OPENING_BALANCE,
  "fx_purchase",
  "fx_exchange",
  "stock_buy",
  "stock_sell",
  // Cash dividend paid from a stock to USD cash — return of capital, not a checking-funded deposit.
  "dividend_payout",
  // Bank-paid yield on cuenta_ahorro_vivienda (Abonos / Intereses) — P/L, not a funded deposit.
  SAVINGS_EARNINGS_FLOW_KIND,
  // Commission charged to a cash balance — P/L cost, never a checking-funded deposit.
  CASH_FEE_FLOW_KIND,
  // An option's premium moves between a contract account and USD cash; an expiry or an assignment
  // moves contracts — none is a checking-funded deposit.
  ...OPTION_UNITS_FLOW_KINDS,
]);

// AFP and AFC inflows come from payroll (pre-tax payslip deductions), not from a checking/CC
// expense — they never have a matching outflow to link against, so accounts of these kinds are
// excluded from reconciliation entirely (filtered by account, `PAYROLL_FUNDED_KINDS`) rather than
// showing up as perpetually "unlinked".

// The DAP ledger account (import:dap) holds term-deposit principal between checking round-trips.
// Its checking counterparts (Cargo Mercado Capitales out, DAP ... ABONADO back) are already netted
// as internal on the checking side, so DAP inflows/outflows are excluded from reconciliation on
// both sides — including them would demand links for flows the matcher intentionally ignores.

// The checking bucket (`listCheckingRoleAccountIds`: peso accounts, wallets included, and foreign ones) is the
// *funding source* for this feature, never a reconciliation target. Its own inflows are income
// (salary) and internal corriente↔vista transfers — out of scope here (handled by the future
// liquidaciones / income tab). We reconcile money crossing the checking-bucket boundary into other
// net-worth buckets, not flows inside it.
//
// A deposit in another currency — a single-leg row in dollars, euros, … buying units of a non-cash
// account, the deposit event `accountDeposits.ts` counts — reconciles like a peso one, at its own
// amount priced at the day's rate, and its "checking present" reads the listed months of the
// checking accounts held in that currency: a dollar deposit is funded from a dollar account, a euro
// one from a euro account. Foreign transfers (US checking → a Roth IRA's shares) are transfer rows
// and need no link, like peso transfers; a foreign cash account is never a target (`foreignCashIds`).

/** The months a checking account held in `currency` lists a movement in (either direction). */
function loadForeignCheckingMonthsWithData(currency: string): Set<string> {
  const months = new Set<string>();
  for (const accountId of listForeignCheckingAccountIds().filter((id) => isForeignCashAccountIn(id, currency))) {
    for (const direction of ["in", "out"] as const) {
      for (const m of listForeignCheckingMovements(accountId, direction)) {
        const month = monthKeyFromYmd(m.occurred_on);
        if (month != null) months.add(month);
      }
    }
  }
  return months;
}

// Coverage is decided by cuenta_corriente specifically, not the union of every movement-balance
// cash account. cuenta_vista also holds checking-like data and can independently explain (link)
// a deposit, but it does not capture the same transactions as cuenta_corriente — a deposit with
// no match in either account cannot be ruled out as "funded via a missing cuenta_corriente
// cartola month" just because cuenta_vista happens to have data for that same calendar month.
function loadCuentaCorrienteMonthsWithData(): Set<string> {
  const months = new Set<string>();
  for (const accountId of listMovementBalanceCashAccountIds()) {
    if (accountKindSlugForAccountId(accountId) !== "cuenta_corriente") continue;
    for (const m of getCheckingCartolaImportedMonths(accountId) ?? []) months.add(m);
  }
  return months;
}

type UnlinkedStatus = "unlinked_no_checking_source" | "unlinked_for_person" | "unlinked_checking_present";
const UNLINKED_STATUSES: ReadonlySet<string> = new Set<UnlinkedStatus>(["unlinked_no_checking_source", "unlinked_for_person", "unlinked_checking_present"]);

/**
 * Why a peso row has no bank line, in this order:
 *  - `unlinked_for_person`: a line fits it and nothing proves the pair, or more than one fits: it waits in the
 *    mirrors panel (`listMirrorPairCandidates`). So does a redemption the page itself offers credits for
 *    (`CapitalReturnOffers`), further apart or in parts, and a broker's deposit it offers lines for;
 *  - `unlinked_no_checking_source`: the cuenta corriente has no cartola that month, or any peso checking account
 *    has a history gap (`bankHistoryGaps.ts`) on the days its line could be: the line may be in the missing one;
 *  - `unlinked_checking_present`: the statements are on file and none lists it.
 */
function unlinkedReader(candidates: readonly MirrorPairCandidate[]): (r: { movement_id: number | null; account_id: number; occurred_on: string; side: "deposit" | "redemption" }) => UnlinkedStatus {
  const waiting = new Set(
    candidates.flatMap((c) => [c.out, c.in, ...[...c.out_alternatives, ...c.in_alternatives].map((a) => a.leg)].map((l) => l.movement_id))
  );
  const checkingMonths = loadCuentaCorrienteMonthsWithData();
  const gaps = listMovementBalanceCashAccountIds().flatMap((id) => openBankHistoryGaps(id));
  return ({ movement_id, account_id, occurred_on, side }) => {
    if (movement_id != null && waiting.has(movement_id)) return "unlinked_for_person";
    const month = monthKeyFromYmd(occurred_on);
    if (month == null || !checkingMonths.has(month)) return "unlinked_no_checking_source";
    const [from, to] = MONTH_PRECISION_ACCOUNT_KIND_SLUGS.has(accountKindSlugForAccountId(account_id) ?? "")
      ? [`${month}-01`, monthEndUtcYmd(month)]
      : side === "deposit"
        ? [addDaysIso(occurred_on, -MIRROR_PAIR_MAX_DAY_GAP), occurred_on]
        : [occurred_on, addDaysIso(occurred_on, MIRROR_PAIR_MAX_DAY_GAP)];
    return gaps.some((g) => g.from_day <= to && g.to_day >= from) ? "unlinked_no_checking_source" : "unlinked_checking_present";
  };
}

type RawMovementRow = MovementAmountFields & {
  id: number;
  account_id: number;
  occurred_on: string;
  units_delta: number | null;
  flow_kind: string | null;
  note: string | null;
};

function loadPositiveInflowMovements(
  accountIds: number[],
  budaBufferId: number | null
): RawMovementRow[] {
  if (accountIds.length === 0) return [];
  const ph = accountIds.map(() => "?").join(",");
  // On the Buda buffer, only `abono` inflows cross the checking boundary; `sell` inflows come from
  // selling coins (internal to the crypto bucket) and must not count as deposits needing an outflow.
  const budaFilter =
    budaBufferId != null
      ? ` AND NOT (m.account_id = ${budaBufferId} AND NOT EXISTS (SELECT 1 FROM buda_wallet_movement_kinds b WHERE b.movement_id = m.id AND b.kind = 'abono'))`
      : "";
  // A peso inflow, or a single-leg row in another currency buying units (the foreign deposit event).
  return db
    .prepare(
      `SELECT m.id, m.account_id, m.occurred_on, ${minorAmountSql("m.amount_minor", "m.currency")} AS amount, m.currency, ${minorAmountSql("m.counter_amount_minor", "m.counter_currency")} AS counter_amount, m.counter_currency, m.units_delta, m.flow_kind, m.note
       FROM movements m
       WHERE m.account_id IN (${ph})
         AND (${MOVEMENT_CLP_LEG_SQL} > 0
              OR (m.currency <> '${HOME_CURRENCY}' AND m.counter_currency IS NULL AND ${minorAmountSql("m.amount_minor", "m.currency")} > 0 AND m.units_delta IS NOT NULL))
         ${budaFilter}
       ORDER BY m.occurred_on, m.id`
    )
    .all(...accountIds) as RawMovementRow[];
}

/**
 * A deposit row made in another currency than pesos: its own amount (positive) and currency, else
 * null (see `loadPositiveInflowMovements`). A foreign row that buys no units is no deposit here.
 */
function foreignDepositLeg(m: RawMovementRow): { currency: string; amount: number } | null {
  if (isHomeCurrency(m.currency) || m.counter_currency != null) return null;
  return m.units_delta != null && m.amount > 0 ? { currency: m.currency, amount: m.amount } : null;
}

/**
 * A foreign deposit's dollar leg: its own amount when it is in dollars, else that amount at the
 * day's rate between its currency and the dollar (never through its pesos); null with no rate on file.
 */
function foreignDepositUsd(leg: { currency: string; amount: number }, ymd: string): number | null {
  return convertFlowOrNull(leg.amount, leg.currency, "usd", ymd);
}

/**
 * Reclassify direct net-worth ↔ net-worth transfers that bypass checking. A still-unlinked deposit in
 * one account and a still-unlinked redemption of the same amount in a *different* account, within a few
 * days, are two legs of one internal move (no checking counterpart by construction — both lists already
 * exclude checking). Pairs are consumed 1:1, closest-gap first, so same-amount peers don't strand each
 * other; both legs become `resolved_internal_transfer`. Only unlinked rows are touched, so a leg that
 * already matched a real checking flow is never stolen. Mutates the passed arrays in place.
 */
export function resolveInternalNetWorthTransfers(
  rows: DepositReconciliationRow[],
  redemptions: DepositRedemptionRow[]
): void {
  const isUnlinked = (s: DepositReconciliationStatus | DepositRedemptionStatus): boolean =>
    UNLINKED_STATUSES.has(s);

  // One with a bank line that fits is a person's: money that left the bank came from no other account.
  const deposits = rows.filter((r) => isUnlinked(r.status) && r.lines.length === 0);
  const redeemed = redemptions.filter((r) => isUnlinked(r.status));

  // Closest gap first, then larger amounts, so the most confident pairs claim their legs first.
  // Same-amount peers at the same gap pair in list order (`nearest_global`): today's rule, declared.
  const { pairs } = pairOneToOne(deposits, redeemed, {
    strategy: "nearest_global",
    accepts: (dep, red) =>
      red.account_id !== dep.account_id &&
      Math.round(red.amount_clp) === Math.round(dep.amount_clp) &&
      dayWithinWindow(dep.occurred_on, red.occurred_on, MATCH_WINDOWS.internal_transfer_legs),
    distance: (dep, red) => Math.abs(daysBetweenIso(dep.occurred_on, red.occurred_on)),
    tieBreak: (a, b) => b.left.amount_clp - a.left.amount_clp,
  });
  for (const p of pairs) {
    p.left.status = "resolved_internal_transfer";
    p.right.status = "resolved_internal_transfer";
    p.right.offers = [];
    p.right.cash_credits = null;
    p.right.cash_search = null;
  }
}

/**
 * What a transfer row says of the outflow that is its from-leg, whatever its currency: the row names where the
 * money went, so no amount or day is matched.
 *  - to a net-worth account outside the checking bucket (another fund, a broker's cash, a stock bought with it):
 *    `resolved_internal_transfer`, no bank line exists;
 *  - into checking: `linked` when the bank's documents hold it (`transferBankEvidence.ts`). One known only from a
 *    mail or a person has no bank line yet: null, and the row says why like any other.
 * Null too when the outflow is no transfer.
 */
function transferOutflowReader(
  netWorthAccountIds: ReadonlySet<number>,
  checkingBucketIds: ReadonlySet<number>
): (movementId: number) => "resolved_internal_transfer" | "linked" | null {
  const transfer = db.prepare(`SELECT from_account_id, to_account_id FROM movements WHERE id = ? AND account_id IS NULL AND from_account_id IS NOT NULL AND to_account_id IS NOT NULL`);
  const bankHolds = transferBankEvidence();
  return (movementId) => {
    const t = transfer.get(movementId) as { from_account_id: number; to_account_id: number } | undefined;
    if (t == null) return null;
    if (checkingBucketIds.has(t.to_account_id)) return bankHolds(movementId, t.to_account_id) ? "linked" : null;
    return netWorthAccountIds.has(t.to_account_id) && !checkingBucketIds.has(t.from_account_id) ? "resolved_internal_transfer" : null;
  };
}

/** @heavy Classify all net-worth positive inflows against the deposit links (`funded_deposit` flow links). */
export function classifyDepositsReconciliation(): DepositReconciliationLedger {
  clearFxConversionWarnings();

  const accounts = listDepositFlowAccounts(false);
  const accountMap = new Map(accounts.map((a) => [a.account_id, a]));
  const foreignCashIds = new Set(accounts.map((a) => a.account_id).filter((id) => isForeignCashAccount(id)));
  const checkingBucketIds = listCheckingRoleAccountIds();
  // Crypto coins are funded internally by the Buda buffer, not directly by checking — exclude them;
  // the buffer's abono deposits are the reconcilable targets (see loadPositiveInflowMovements).
  const cryptoCoinIds = loadCryptoCoinAccountIdsFundedByBuda();
  const budaBufferId = loadBudaBufferAccountId();
  const nonUsdIds = accounts
    .map((a) => a.account_id)
    .filter((id) => !foreignCashIds.has(id))
    .filter((id) => !checkingBucketIds.has(id))
    .filter((id) => !cryptoCoinIds.has(id))
    .filter((id) => {
      const kindSlug = accountKindSlugForAccountId(id);
      return (
        kindSlug == null ||
        (!PAYROLL_FUNDED_KINDS.has(kindSlug) && kindSlug !== TERM_DEPOSIT_KIND)
      );
    });

  const linkSourceByMovementId = loadBestLinkSourceByMovementId();
  const taxRefundMovementIds = new Set(loadF22RefundMovements().map((r) => r.movement_id));
  const savingsDeposits = savingsDepositsByMovement();
  const mirrorCandidates = listMirrorPairCandidates();
  const whyUnlinked = unlinkedReader(mirrorCandidates);
  const foreignCheckingMonths = new Map<string, Set<string>>();
  const foreignCheckingMonthsIn = (currency: string): Set<string> => {
    let months = foreignCheckingMonths.get(currency);
    if (!months) {
      months = loadForeignCheckingMonthsWithData(currency);
      foreignCheckingMonths.set(currency, months);
    }
    return months;
  };

  const movements = loadPositiveInflowMovements(nonUsdIds, budaBufferId);

  const rows: DepositReconciliationRow[] = [];
  let fxError = false;

  for (const m of movements) {
    if (m.flow_kind != null && NON_CAPITAL_FLOW_KINDS.has(m.flow_kind)) continue;
    // APV-A "aporte estatal" — the yearly state match, not the user's own money — never has a
    // checking outflow behind it. Excluded so it isn't a false-positive unmatched inflow.
    if (movementIsStateContribution(m.flow_kind)) continue;

    const acc = accountMap.get(m.account_id);
    if (!acc) continue;
    const category = depositFlowCategoryFromGroupSlug(acc.group_slug);
    if (!category) continue;

    const foreign = foreignDepositLeg(m);
    // A foreign deposit: its own amount, in pesos at the day's rate (as the deposit event prices it).
    const amount_clp =
      foreign != null
        ? foreignCashToClpAt(foreign.amount, foreign.currency, m.occurred_on, `depositReconciliation:${m.id}`)
        : Math.round(requireMovementClp(m, `depositReconciliation:${m.id}`));
    const amount_usd_raw = foreign != null ? foreignDepositUsd(foreign, m.occurred_on) : clpToUsdAtDate(amount_clp, m.occurred_on);
    if (amount_usd_raw == null || !Number.isFinite(amount_usd_raw)) {
      if (amount_clp !== 0) fxError = true;
    }
    const amount_usd = amount_usd_raw != null && Number.isFinite(amount_usd_raw) ? amount_usd_raw : null;

    const linkSource = linkSourceByMovementId.get(m.id);
    const savingsDeposit = savingsDeposits.get(m.id);
    let status: DepositReconciliationStatus;
    if (linkSource === "auto" || linkSource === "manual") {
      status = "linked";
    } else if (taxRefundMovementIds.has(m.id)) {
      // A tax refund paid by the Tesorería straight into this account (f22_settlements): income
      // from outside, never a checking outflow.
      status = "resolved_tax_refund";
    } else if (savingsDeposit?.funding === "outside") {
      status = "resolved_outside_deposit";
    } else if (foreign != null) {
      const month = monthKeyFromYmd(m.occurred_on);
      status =
        month != null && foreignCheckingMonthsIn(foreign.currency).has(month)
          ? "unlinked_checking_present"
          : "unlinked_no_checking_source";
    } else {
      // A deposit no debit explains stays unlinked until a person says someone else paid it in (the fabricated
      // mirrors and the family / own funding splits were retired, migration 294: history is not recreated).
      status = whyUnlinked({ movement_id: m.id, account_id: m.account_id, occurred_on: m.occurred_on, side: "deposit" });
    }

    rows.push({
      movement_id: m.id,
      occurred_on: m.occurred_on,
      account_id: m.account_id,
      account_name: acc.name,
      category,
      amount_clp,
      amount_usd,
      ...(foreign != null ? { native: foreign } : {}),
      status,
      lines: [],
      outside_deposit: outsideDepositState(savingsDeposit),
    });
  }

  const accountNameStmt = db.prepare(`SELECT name FROM accounts WHERE id = ?`);
  const accountNameFor = (accountId: number | null): string | null => {
    if (accountId == null) return null;
    const fromMap = accountMap.get(accountId)?.name;
    if (fromMap != null) return fromMap;
    const row = accountNameStmt.get(accountId) as { name: string } | undefined;
    return row?.name ?? null;
  };

  // Negative deposits (redemptions): net-worth capital leaving a non-checking account back into
  // checking. The income filter's own verdicts, so this view can never disagree with what income
  // excludes as a capital return: one outflow is one credit, or waits for a person.
  // Built before the deposit totals so the internal-transfer pass can reclassify both sides first.
  const { claims: capitalReturnClaims, offers } = loadCapitalReturnClaimsAndOffers();
  const bankRow = bankRowReader(accountNameFor, () => (fxError = true));
  for (const [depositId, lines] of depositLinesOffered()) {
    const row = rows.find((r) => r.movement_id === depositId);
    if (row == null || !row.status.startsWith("unlinked")) continue;
    row.status = "unlinked_for_person";
    row.lines = lines.map(bankRow);
  }
  const confirmed = new Map<number, ReturnCredit[]>();
  for (const l of handReturnLinks()) confirmed.set(l.withdrawal_movement_id, [...(confirmed.get(l.withdrawal_movement_id) ?? []), bankRow(l.credit_movement_id)]);
  const spentInCash = new Map<number, CashSpent>();
  const cashWithdrawals = listCashWithdrawals();
  const takenInCash = new Set(cashWithdrawals.map((w) => w.movement_id));
  for (const w of cashWithdrawals) {
    if (w.spent_clp === 0) continue;
    const amount_usd = clpToUsdAtDate(w.spent_clp, w.occurred_on);
    if (amount_usd == null) fxError = true;
    spentInCash.set(w.movement_id, { occurred_on: w.occurred_on, amount_clp: w.spent_clp, amount_usd });
  }
  const offered = (sets: number[][] | undefined) => (sets ?? []).map((ids) => ids.map(bankRow));
  const transferOutflow = transferOutflowReader(new Set(accounts.map((a) => a.account_id)), checkingBucketIds);
  const redemptions: DepositRedemptionRow[] = [];
  for (const outflow of loadNetWorthCapitalReturnLedgerOutflows()) {
    // Term deposits, coins and moves inside an account never appear here: the loader leaves them out.
    const acc = accountMap.get(outflow.account_id);
    if (!acc) continue;
    const category = depositFlowCategoryFromGroupSlug(acc.group_slug);
    if (!category) continue;

    const amount_clp = Math.round(outflow.amount_clp);
    const amount_usd_raw = clpToUsdAtDate(amount_clp, outflow.occurred_on);
    if ((amount_usd_raw == null || !Number.isFinite(amount_usd_raw)) && amount_clp !== 0) fxError = true;
    const amount_usd = amount_usd_raw != null && Number.isFinite(amount_usd_raw) ? amount_usd_raw : null;

    const movementId = depositEventMovementId(outflow.claim_key);
    const claimKey = netWorthCapitalLedgerOutflowPairKey(outflow);
    const status: DepositRedemptionStatus =
      transferOutflow(movementId) ??
      (spentInCash.has(movementId)
        ? "taken_in_cash"
        : capitalReturnClaims.outflowKeys.has(claimKey) || outflow.explained === "cash"
        ? "linked"
        : // Linked to a movement of an investment: no bank credit is missing.
          outflow.explained === "link"
          ? "resolved_internal_transfer"
          : capitalReturnClaims.waitingOutflowKeys.has(claimKey) || offers.withdrawals.has(movementId)
            ? "unlinked_for_person"
            : whyUnlinked({ movement_id: movementId, account_id: outflow.account_id, occurred_on: outflow.occurred_on, side: "redemption" }));

    redemptions.push({
      movement_id: movementId,
      occurred_on: outflow.occurred_on,
      account_id: outflow.account_id,
      account_name: acc.name,
      category,
      amount_clp,
      amount_usd,
      status,
      offers: status === "unlinked_for_person" ? offered(offers.withdrawals.get(movementId)) : [],
      confirmed: confirmed.get(movementId) ?? [],
      cash_credits: offers.cash.get(movementId)?.near.map(bankRow) ?? null,
      cash_search: offers.cash.get(movementId)?.search ?? null,
      taken_in_cash: takenInCash.has(movementId),
      cash_spent: spentInCash.get(movementId) ?? null,
    });
  }

  // Internal net-worth ↔ net-worth transfers (e.g. one Fintual goal → another) never
  // cross the checking boundary, so neither leg has a checking counterpart. Pair a still-unlinked
  // deposit with a still-unlinked redemption of the same amount in a different account within a few
  // days and mark both `resolved_internal_transfer` — they net out and are out of reconciliation scope.
  resolveInternalNetWorthTransfers(rows, redemptions);

  // Manually-asserted `deposits` outflows: recompute the assertion pass (same deterministic logic
  // that wrote the auto links at gastos sync) so every asserted line is visible here — linked when
  // a unique candidate existed, asserted_unmatched otherwise (never guessed).
  const manual_assertions: DepositManualAssertionRow[] = computeManualDepositAssertions(
    loadFinalizedCheckingGastosLinesReadOnly()
  ).map((a) => {
    const amount_usd_raw = clpToUsdAtDate(a.amount_clp, a.occurred_on);
    if ((amount_usd_raw == null || !Number.isFinite(amount_usd_raw)) && a.amount_clp !== 0) {
      fxError = true;
    }
    return {
      purchase_key: a.purchase_key,
      account_id: a.account_id,
      account_name: accountNameFor(a.account_id) ?? String(a.account_id),
      occurred_on: a.occurred_on,
      merchant: a.merchant,
      amount_clp: a.amount_clp,
      amount_usd: amount_usd_raw != null && Number.isFinite(amount_usd_raw) ? amount_usd_raw : null,
      deposit_movement_id: a.deposit_movement_id,
      deposit_account_id: a.deposit_account_id,
      deposit_account_name: accountNameFor(a.deposit_account_id),
      candidate_count: a.candidate_count,
      status: a.deposit_movement_id != null ? "linked" : "asserted_unmatched",
    };
  });
  manual_assertions.sort(
    (a, b) => b.occurred_on.localeCompare(a.occurred_on) || a.purchase_key.localeCompare(b.purchase_key)
  );

  // A line waiting for a person is listed only when its broker's row is not listed above as waiting.
  const listedAsWaiting = new Set([
    ...rows.filter((r) => r.status === "unlinked_for_person").map((r) => r.movement_id),
    ...redemptions.filter((r) => r.status === "unlinked_for_person").map((r) => r.movement_id),
  ]);
  const broker_lines: DepositBrokerLineRow[] = listBrokerNamedLines(() => mirrorCandidates, () => ({ claimed: capitalReturnClaims.byCredit, wires: offers.wires }))
    .filter((l) => !offers.wires.has(l.movement_id) && !l.waits_on.some((id) => listedAsWaiting.has(id)))
    .map(({ waits_on: _waits, broker: _broker, ...l }) => {
      const amount_usd = clpToUsdAtDate(l.amount_clp, l.occurred_on);
      if (amount_usd == null) fxError = true;
      return { ...l, account_name: accountNameFor(l.account_id) ?? String(l.account_id), amount_usd };
    });

  const sentBackIds = new Set([...offers.wires.keys(), ...handReturnLinks().filter((l) => l.sent_back).map((l) => l.withdrawal_movement_id)]);
  const newestFirst = (a: ReturnCredit, b: ReturnCredit) => b.occurred_on.localeCompare(a.occurred_on) || compareSameDay(b.movement_id, a.movement_id);
  const sent_back_wires: SentBackWireRow[] = [...sentBackIds]
    .map((id) => ({ ...bankRow(id), offers: offered(offers.wires.get(id)), confirmed: confirmed.get(id) ?? [] }))
    .sort(newestFirst);
  const own_transfers = oneSidedOwnTransfers(capitalReturnClaims.byCredit).map((l) => bankRow(l.movement_id)).sort(newestFirst);

  rows.sort((a, b) => b.occurred_on.localeCompare(a.occurred_on) || a.account_name.localeCompare(b.account_name));
  redemptions.sort(
    (a, b) => b.occurred_on.localeCompare(a.occurred_on) || a.account_name.localeCompare(b.account_name)
  );

  return {
    rows,
    redemptions,
    manual_assertions,
    broker_lines,
    sent_back_wires,
    own_transfers,
    fx_conversion_error: fxError,
    fx_conversion_warnings: takeFxConversionWarnings(),
  };
}

// --- one display unit (`GET /api/flows/deposits/reconciliation?unit=`) ------------------------

/** Reads a single row of a peso bank account as the page lists it, its amount signed for the account. */
function bankRowReader(accountNameFor: (accountId: number) => string | null, noRate: () => void): (movementId: number) => ReturnCredit {
  const stmt = db.prepare(`SELECT id AS movement_id, occurred_on, account_id, ${MOVEMENT_CLP_LEG_SQL} AS amount_clp FROM movements WHERE id = ? AND account_id IS NOT NULL`);
  return (movementId) => {
    const row = stmt.get(movementId) as Pick<ReturnCredit, "movement_id" | "occurred_on" | "account_id" | "amount_clp"> | undefined;
    if (row == null) throw new Error(`movement ${movementId} is no single row of an account`);
    const amount_usd = clpToUsdAtDate(row.amount_clp, row.occurred_on);
    if (amount_usd == null) noRate();
    return { ...row, account_name: accountNameFor(row.account_id) ?? String(row.account_id), description: movementDescription(movementId), amount_usd };
  };
}

type Unitless<R> = Omit<R, "amount_clp" | "amount_usd" | "native"> & { amount: number | null };

export type DepositReconciliationUnitTotals = { count: number; total: number | null };

export type DepositReconciliationUnitByMonth = {
  month: string;
  linked: number | null;
  resolved_tax_refund: number | null;
  resolved_outside_deposit: number | null;
  resolved_internal_transfer: number | null;
  unlinked_no_checking_source: number | null;
  unlinked_for_person: number | null;
  unlinked_checking_present: number | null;
  total: number | null;
};

/** The reconciliation in one display unit: each amount its legs in the unit (`flowLegsInUnit`), totals summed from them. */
export type DepositReconciliationUnitPayload = {
  unit: string;
  rows: DepositInUnit[];
  by_status: Record<DepositReconciliationStatus, DepositReconciliationUnitTotals>;
  by_month: DepositReconciliationUnitByMonth[];
  redemptions: RedemptionInUnit[];
  redemptions_by_status: Record<DepositRedemptionStatus, DepositReconciliationUnitTotals>;
  manual_assertions: Unitless<DepositManualAssertionRow>[];
  broker_lines: Unitless<DepositBrokerLineRow>[];
  sent_back_wires: InUnitWithAnswer<SentBackWireRow>[];
  own_transfers: Unitless<OwnTransferRow>[];
  fx_conversion_error: boolean;
  fx_conversion_warnings: FxConversionWarning[];
};

function addOrNull(total: number | null, v: number | null): number | null {
  return total == null || v == null ? null : total + v;
}

function inUnit<
  R extends { amount_clp: number; amount_usd: number | null; occurred_on: string; native?: { currency: string; amount: number } }
>(r: R, unit: string): Unitless<R> {
  const { amount_clp, amount_usd, native, ...rest } = r;
  const legs = { clp: amount_clp, usd: amount_usd };
  return {
    ...rest,
    amount: flowLegsInUnit(
      native != null ? { ...legs, native: native.currency, native_amount: native.amount } : legs,
      r.occurred_on,
      unit
    ),
  } as Unitless<R>;
}

type InUnitWithAnswer<R> = Omit<Unitless<R>, "offers" | "confirmed"> & ReturnAnswer<Unitless<ReturnCredit>>;

/** {@link inUnit} of a row and of the credits it lists, each at its own day. */
function inUnitWithAnswer<R extends ReturnAnswer<ReturnCredit> & Parameters<typeof inUnit>[0]>(r: R, unit: string): InUnitWithAnswer<R> {
  return { ...inUnit(r, unit), offers: r.offers.map((set) => set.map((c) => inUnit(c, unit))), confirmed: r.confirmed.map((c) => inUnit(c, unit)) };
}

type DepositInUnit = Omit<Unitless<DepositReconciliationRow>, "lines"> & { lines: Unitless<ReturnCredit>[] };

type RedemptionInUnit = Omit<InUnitWithAnswer<DepositRedemptionRow>, "cash_credits" | "cash_spent" | "cash_search"> & CashAnswer<Unitless<ReturnCredit>, Unitless<CashSpent>>;

function redemptionInUnit({ cash_search: _search, ...r }: DepositRedemptionRow, unit: string): RedemptionInUnit {
  return {
    ...inUnitWithAnswer(r, unit),
    cash_credits: r.cash_credits?.map((c) => inUnit(c, unit)) ?? null,
    cash_spent: r.cash_spent == null ? null : inUnit(r.cash_spent, unit),
  };
}

/**
 * `GET /api/flows/deposits/reconciliation/cash/search`: every cash deposit a person may say is part of the withdrawal, the
 * list {@link DepositRedemptionRow.cash_search} the write checks against. Null when none can be said of it.
 */
export function cashDepositSearch(withdrawalId: number, unit: string): CashDepositSearchPayload | null {
  const found = classifyDepositsReconciliation().redemptions.find((r) => r.movement_id === withdrawalId)?.cash_search;
  if (found == null) return null;
  const nameOf = db.prepare(`SELECT name FROM accounts WHERE id = ?`).pluck();
  const bankRow = bankRowReader((id) => nameOf.get(id) as string, () => {});
  return { unit, from: found.from, to: found.to, credits: found.credits.map((id) => inUnit(bankRow(id), unit)) };
}

function statusTotals<S extends string>(
  statuses: readonly S[],
  rows: readonly { status: S; amount: number | null }[]
): Record<S, DepositReconciliationUnitTotals> {
  const out = {} as Record<S, DepositReconciliationUnitTotals>;
  for (const s of statuses) out[s] = { count: 0, total: 0 };
  for (const r of rows) {
    const b = out[r.status];
    b.count += 1;
    b.total = addOrNull(b.total, r.amount);
  }
  return out;
}

/** `GET /api/flows/deposits/reconciliation?unit=`: the classified rows, each amount in `unit`, and their totals. */
export function buildDepositsReconciliationPayload(unit: string): DepositReconciliationUnitPayload {
  return depositsReconciliationInUnit(classifyDepositsReconciliation(), unit);
}

export function depositsReconciliationInUnit(p: DepositReconciliationLedger, unit: string): DepositReconciliationUnitPayload {
  const rows = p.rows.map((r) => ({ ...inUnit(r, unit), lines: r.lines.map((l) => inUnit(l, unit)) }));
  const redemptions = p.redemptions.map((r) => redemptionInUnit(r, unit));
  const byMonth = new Map<string, DepositReconciliationUnitByMonth>();
  for (const r of rows) {
    const month = monthKeyFromYmd(r.occurred_on) ?? r.occurred_on.slice(0, 7);
    let pt = byMonth.get(month);
    if (!pt) {
      pt = {
        month,
        linked: 0,
        resolved_tax_refund: 0,
        resolved_outside_deposit: 0,
        resolved_internal_transfer: 0,
        unlinked_no_checking_source: 0,
        unlinked_for_person: 0,
        unlinked_checking_present: 0,
        total: 0,
      };
      byMonth.set(month, pt);
    }
    pt.total = addOrNull(pt.total, r.amount);
    pt[r.status] = addOrNull(pt[r.status], r.amount);
  }
  return {
    unit,
    rows,
    by_status: statusTotals(DEPOSIT_RECONCILIATION_STATUSES, rows),
    by_month: [...byMonth.values()].sort((a, b) => b.month.localeCompare(a.month)),
    redemptions,
    redemptions_by_status: statusTotals(DEPOSIT_REDEMPTION_STATUSES, redemptions),
    manual_assertions: p.manual_assertions.map((r) => inUnit(r, unit)),
    broker_lines: p.broker_lines.map((r) => inUnit(r, unit)),
    sent_back_wires: p.sent_back_wires.map((r) => inUnitWithAnswer(r, unit)),
    own_transfers: p.own_transfers.map((r) => inUnit(r, unit)),
    fx_conversion_error: p.fx_conversion_error,
    fx_conversion_warnings: p.fx_conversion_warnings,
  };
}

// --- the page (`GET /api/flows/deposits/reconciliation?unit=`) ----------------------------------
//
// The display shape: every list by calendar month, newest first, with its counts and totals, in
// the order the page draws them. The client only picks.

/** The order the page lists the deposit groups in: what needs a look first. */
const DEPOSIT_SECTION_ORDER: readonly DepositReconciliationStatus[] = [
  "unlinked_for_person",
  "unlinked_checking_present",
  "unlinked_no_checking_source",
  "resolved_internal_transfer",
  "resolved_tax_refund",
  "resolved_outside_deposit",
  "linked",
];

const REDEMPTION_SECTION_ORDER: readonly DepositRedemptionStatus[] = [
  "unlinked_for_person",
  "unlinked_checking_present",
  "unlinked_no_checking_source",
  "resolved_internal_transfer",
  "taken_in_cash",
  "linked",
];

/** A calendar month of a list: its rows, newest first, and their total (null when a row has no value in the unit). */
export type DepositReconciliationMonth<R> = { month: string; total: number | null; rows: R[] };

/** One status' rows as the page lists them. A status with no rows is a section with no months. */
export type DepositReconciliationSection<S extends string, R> = {
  status: S;
  count: number;
  total: number | null;
  months: DepositReconciliationMonth<R>[];
};

/** A month of «By month»: its total and each status that has rows in it, in section order. */
export type DepositReconciliationMonthStatuses = {
  month: string;
  total: number | null;
  statuses: { status: DepositReconciliationStatus; total: number | null }[];
};

/** A list by month whose rows do not add up to a figure. */
type UntotalledList<R> = { count: number; months: { month: string; rows: R[] }[] };

export type DepositReconciliationPagePayload = {
  unit: string;
  deposits: {
    count: number;
    total: number | null;
    sections: DepositReconciliationSection<DepositReconciliationStatus, DepositInUnit>[];
    by_month: DepositReconciliationMonthStatuses[];
  };
  redemptions: {
    count: number;
    total: number | null;
    sections: DepositReconciliationSection<DepositRedemptionStatus, RedemptionInUnit>[];
  };
  /** The checking outflows marked as deposits that found no deposit, and how many found theirs. */
  manual_assertions: {
    count: number;
    total: number | null;
    linked_count: number;
    months: DepositReconciliationMonth<Unitless<DepositManualAssertionRow>>[];
  };
  /** The bank lines that name a broker and have no movement of it. Credits and debits: they have no total. */
  broker_lines: UntotalledList<Unitless<DepositBrokerLineRow>>;
  /** The wires to a fund that may have come back, and the ones a person said did. */
  sent_back_wires: { waiting: UntotalledList<InUnitWithAnswer<SentBackWireRow>>; confirmed: UntotalledList<InUnitWithAnswer<SentBackWireRow>> };
  /** The bank lines that name an own account and have no other side on file. */
  own_transfers: UntotalledList<Unitless<OwnTransferRow>>;
  fx_conversion_error: boolean;
  fx_conversion_warnings: FxConversionWarning[];
};

function sumOrNull(rows: readonly { amount: number | null }[]): number | null {
  return rows.reduce<number | null>((s, r) => addOrNull(s, r.amount), 0);
}

/** Rows (already newest first) grouped by their `YYYY-MM`, newest month first. */
function reconciliationMonths<R extends { occurred_on: string; amount: number | null }>(
  rows: readonly R[]
): DepositReconciliationMonth<R>[] {
  const byMonth = new Map<string, R[]>();
  for (const r of rows) {
    const month = r.occurred_on.slice(0, 7);
    const list = byMonth.get(month);
    if (list) list.push(r);
    else byMonth.set(month, [r]);
  }
  return [...byMonth.entries()]
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([month, rs]) => ({ month, total: sumOrNull(rs), rows: rs }));
}

function untotalledList<R extends { occurred_on: string; amount: number | null }>(rows: readonly R[]): UntotalledList<R> {
  return { count: rows.length, months: reconciliationMonths(rows).map(({ month, rows: own }) => ({ month, rows: own })) };
}

function reconciliationSections<S extends string, R extends { status: S; occurred_on: string; amount: number | null }>(
  order: readonly S[],
  rows: readonly R[]
): DepositReconciliationSection<S, R>[] {
  return order.map((status) => {
    const own = rows.filter((r) => r.status === status);
    return { status, count: own.length, total: sumOrNull(own), months: reconciliationMonths(own) };
  });
}

export function buildDepositsReconciliationPagePayload(unit: string): DepositReconciliationPagePayload {
  return depositsReconciliationPage(buildDepositsReconciliationPayload(unit));
}

/** {@link DepositReconciliationUnitPayload} in the shape the page draws. */
export function depositsReconciliationPage(p: DepositReconciliationUnitPayload): DepositReconciliationPagePayload {
  const unmatched = p.manual_assertions.filter((r) => r.status === "asserted_unmatched");
  return {
    unit: p.unit,
    deposits: {
      count: p.rows.length,
      total: sumOrNull(p.rows),
      sections: reconciliationSections(DEPOSIT_SECTION_ORDER, p.rows),
      by_month: reconciliationMonths(p.rows).map((m) => ({
        month: m.month,
        total: m.total,
        statuses: DEPOSIT_SECTION_ORDER.flatMap((status) => {
          const own = m.rows.filter((r) => r.status === status);
          return own.length > 0 ? [{ status, total: sumOrNull(own) }] : [];
        }),
      })),
    },
    redemptions: {
      count: p.redemptions.length,
      total: sumOrNull(p.redemptions),
      sections: reconciliationSections(REDEMPTION_SECTION_ORDER, p.redemptions),
    },
    manual_assertions: {
      count: unmatched.length,
      total: sumOrNull(unmatched),
      linked_count: p.manual_assertions.length - unmatched.length,
      months: reconciliationMonths(unmatched),
    },
    broker_lines: untotalledList(p.broker_lines),
    sent_back_wires: {
      waiting: untotalledList(p.sent_back_wires.filter((r) => r.confirmed.length === 0)),
      confirmed: untotalledList(p.sent_back_wires.filter((r) => r.confirmed.length > 0)),
    },
    own_transfers: untotalledList(p.own_transfers),
    fx_conversion_error: p.fx_conversion_error,
    fx_conversion_warnings: p.fx_conversion_warnings,
  };
}
