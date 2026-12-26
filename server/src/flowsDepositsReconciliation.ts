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
  outflowFlowClaimKey,
} from "./flowsCheckingGastos.js";
import {
  listForeignCheckingAccountIds,
  listForeignCheckingMovements,
  loadNetWorthCapitalReturnLedgerOutflows,
} from "./checkingCartolaLoaders.js";
import { loadCapitalReturnClaims } from "./flowsCheckingInflows.js";
import { OPTION_UNITS_FLOW_KINDS } from "./optionFlowKinds.js";
import {
  clearFxConversionWarnings,
  takeFxConversionWarnings,
  type FxConversionWarning,
} from "./fxConversionWarnings.js";

export type DepositReconciliationStatus =
  | "linked"
  | "resolved_tax_refund"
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
};

const DEPOSIT_RECONCILIATION_STATUSES: readonly DepositReconciliationStatus[] = [
  "linked",
  "resolved_tax_refund",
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
  | "resolved_internal_transfer"
  | "unlinked_no_checking_source"
  | "unlinked_for_person"
  | "unlinked_checking_present";

export type DepositRedemptionRow = {
  occurred_on: string;
  account_id: number;
  account_name: string;
  category: DepositFlowCategory;
  amount_clp: number;
  amount_usd: number | null;
  status: DepositRedemptionStatus;
};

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

/** The classified rows, each with its legs; {@link buildDepositsReconciliationPayload} puts them in a unit. */
export type DepositReconciliationLedger = {
  rows: DepositReconciliationRow[];
  redemptions: DepositRedemptionRow[];
  manual_assertions: DepositManualAssertionRow[];
  broker_lines: DepositBrokerLineRow[];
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

// The checking bucket (cuenta_corriente + cuenta_vista, and the foreign checking accounts) is the
// *funding source* for this feature, never a reconciliation target. Its own inflows are income
// (salary) and internal corriente↔vista transfers — out of scope here (handled by the future
// liquidaciones / income tab). We reconcile money crossing the checking-bucket boundary into other
// net-worth buckets, not flows inside it. listMovementBalanceCashAccountIds() is exactly
// {cuenta_corriente, cuenta_vista}; listForeignCheckingAccountIds() the foreign ones (any currency).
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
 *    mirrors panel (`listMirrorPairCandidates`);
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

  const deposits = rows.filter((r) => isUnlinked(r.status));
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

/** The movement an outflow is or is a leg of, from its event's key (`<account>|m:<id>`, `t:<id>…`, `u:<id>…`); null for an event of no movement. */
function outflowMovementId(claimKey: string): number | null {
  const m = /\|[mtu]:(\d+)(?::|$)/.exec(claimKey);
  return m ? Number(m[1]) : null;
}

/** @heavy Classify all net-worth positive inflows against the deposit links (`funded_deposit` flow links). */
export function classifyDepositsReconciliation(): DepositReconciliationLedger {
  clearFxConversionWarnings();

  const accounts = listDepositFlowAccounts(false);
  const accountMap = new Map(accounts.map((a) => [a.account_id, a]));
  const foreignCashIds = new Set(accounts.map((a) => a.account_id).filter((id) => isForeignCashAccount(id)));
  const checkingBucketIds = new Set([...listMovementBalanceCashAccountIds(), ...listForeignCheckingAccountIds()]);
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
    let status: DepositReconciliationStatus;
    if (linkSource === "auto" || linkSource === "manual") {
      status = "linked";
    } else if (taxRefundMovementIds.has(m.id)) {
      // A tax refund paid by the Tesorería straight into this account (f22_settlements): income
      // from outside, never a checking outflow.
      status = "resolved_tax_refund";
    } else if (foreign != null) {
      const month = monthKeyFromYmd(m.occurred_on);
      status =
        month != null && foreignCheckingMonthsIn(foreign.currency).has(month)
          ? "unlinked_checking_present"
          : "unlinked_no_checking_source";
    } else {
      // A deposit no debit explains stays unlinked, whoever funded it (the fabricated mirrors and
      // the family / own funding splits were retired, migration 294: history is not recreated).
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
    });
  }

  // Negative deposits (redemptions): net-worth capital leaving a non-checking account back into
  // checking. Reuse the income filter's own consumed-outflow set so this view can never disagree with
  // what income excludes as a capital return. Keys are identical (same loadNetWorthCapitalReturnLedgerOutflows).
  // Built before the deposit totals so the internal-transfer pass can reclassify both sides first.
  const capitalReturnClaims = loadCapitalReturnClaims();
  const consumedOutflowKeys = capitalReturnClaims.outflowKeys;
  const transferOutflow = transferOutflowReader(new Set(accounts.map((a) => a.account_id)), checkingBucketIds);
  // Buda buffer outflows are mostly internal (buys fund coins); only `retiro` (Buda → checking) is a
  // real crypto→checking redemption. Keep those, skip the rest of the buffer's outflows and all coin
  // outflows (coin → Buda sells are internal too).
  const budaRetiroKeys = new Set<string>();
  if (budaBufferId != null) {
    const retiros = db
      .prepare(
        `SELECT m.flow_id FROM movements m JOIN buda_wallet_movement_kinds b ON b.movement_id = m.id
         WHERE m.account_id = ? AND b.kind = 'retiro' AND ${MOVEMENT_CLP_LEG_SQL} < 0`
      )
      .all(budaBufferId) as { flow_id: number }[];
    for (const r of retiros) budaRetiroKeys.add(outflowFlowClaimKey(budaBufferId, r.flow_id));
  }
  const redemptions: DepositRedemptionRow[] = [];
  const redemptionMovementIds = new Map<DepositRedemptionRow, number>();
  for (const outflow of loadNetWorthCapitalReturnLedgerOutflows()) {
    // The loader knows checking by its cartola kinds, so it still carries a peso wallet filed under Checking
    // accounts, whose outflows are spending. Left out here by role, like the deposits side; not in the
    // loader, which the income filter reads too.
    if (checkingBucketIds.has(outflow.account_id)) continue;
    // DAP outflows never appear here: kind `dap` is excluded from the matcher candidate pools at
    // the source (MATCHER_EXCLUDED_ACCOUNT_KIND_SLUGS in flowsCheckingGastos).
    if (cryptoCoinIds.has(outflow.account_id)) continue;
    if (
      outflow.account_id === budaBufferId &&
      !budaRetiroKeys.has(netWorthCapitalLedgerOutflowPairKey(outflow))
    ) {
      continue;
    }
    const acc = accountMap.get(outflow.account_id);
    if (!acc) continue;
    const category = depositFlowCategoryFromGroupSlug(acc.group_slug);
    if (!category) continue;

    const amount_clp = Math.round(outflow.amount_clp);
    const amount_usd_raw = clpToUsdAtDate(amount_clp, outflow.occurred_on);
    if ((amount_usd_raw == null || !Number.isFinite(amount_usd_raw)) && amount_clp !== 0) fxError = true;
    const amount_usd = amount_usd_raw != null && Number.isFinite(amount_usd_raw) ? amount_usd_raw : null;

    const movementId = outflowMovementId(outflow.claim_key);
    const status: DepositRedemptionStatus =
      (movementId != null ? transferOutflow(movementId) : null) ??
      (consumedOutflowKeys.has(netWorthCapitalLedgerOutflowPairKey(outflow))
        ? "linked"
        : whyUnlinked({ movement_id: movementId, account_id: outflow.account_id, occurred_on: outflow.occurred_on, side: "redemption" }));

    const row: DepositRedemptionRow = {
      occurred_on: outflow.occurred_on,
      account_id: outflow.account_id,
      account_name: acc.name,
      category,
      amount_clp,
      amount_usd,
      status,
    };
    redemptions.push(row);
    if (movementId != null) redemptionMovementIds.set(row, movementId);
  }

  // Internal net-worth ↔ net-worth transfers (e.g. one Fintual goal → another) never
  // cross the checking boundary, so neither leg has a checking counterpart. Pair a still-unlinked
  // deposit with a still-unlinked redemption of the same amount in a different account within a few
  // days and mark both `resolved_internal_transfer` — they net out and are out of reconciliation scope.
  resolveInternalNetWorthTransfers(rows, redemptions);

  // Manually-asserted `deposits` outflows: recompute the assertion pass (same deterministic logic
  // that wrote the auto links at gastos sync) so every asserted line is visible here — linked when
  // a unique candidate existed, asserted_unmatched otherwise (never guessed).
  const accountNameStmt = db.prepare(`SELECT name FROM accounts WHERE id = ?`);
  const accountNameFor = (accountId: number | null): string | null => {
    if (accountId == null) return null;
    const fromMap = accountMap.get(accountId)?.name;
    if (fromMap != null) return fromMap;
    const row = accountNameStmt.get(accountId) as { name: string } | undefined;
    return row?.name ?? null;
  };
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
    ...redemptions.flatMap((r) => (r.status === "unlinked_for_person" ? (redemptionMovementIds.get(r) ?? []) : [])),
  ]);
  const broker_lines: DepositBrokerLineRow[] = listBrokerNamedLines(() => mirrorCandidates, () => capitalReturnClaims.byCredit)
    .filter((l) => !l.waits_on.some((id) => listedAsWaiting.has(id)))
    .map(({ waits_on: _waits, broker: _broker, ...l }) => {
      const amount_usd = clpToUsdAtDate(l.amount_clp, l.occurred_on);
      if (amount_usd == null) fxError = true;
      return { ...l, account_name: accountNameFor(l.account_id) ?? String(l.account_id), amount_usd };
    });

  rows.sort((a, b) => b.occurred_on.localeCompare(a.occurred_on) || a.account_name.localeCompare(b.account_name));
  redemptions.sort(
    (a, b) => b.occurred_on.localeCompare(a.occurred_on) || a.account_name.localeCompare(b.account_name)
  );

  return {
    rows,
    redemptions,
    manual_assertions,
    broker_lines,
    fx_conversion_error: fxError,
    fx_conversion_warnings: takeFxConversionWarnings(),
  };
}

// --- one display unit (`GET /api/flows/deposits/reconciliation?unit=`) ------------------------

type Unitless<R> = Omit<R, "amount_clp" | "amount_usd" | "native"> & { amount: number | null };

export type DepositReconciliationUnitTotals = { count: number; total: number | null };

export type DepositReconciliationUnitByMonth = {
  month: string;
  linked: number | null;
  resolved_tax_refund: number | null;
  resolved_internal_transfer: number | null;
  unlinked_no_checking_source: number | null;
  unlinked_for_person: number | null;
  unlinked_checking_present: number | null;
  total: number | null;
};

/** The reconciliation in one display unit: each amount its legs in the unit (`flowLegsInUnit`), totals summed from them. */
export type DepositReconciliationUnitPayload = {
  unit: string;
  rows: Unitless<DepositReconciliationRow>[];
  by_status: Record<DepositReconciliationStatus, DepositReconciliationUnitTotals>;
  by_month: DepositReconciliationUnitByMonth[];
  redemptions: Unitless<DepositRedemptionRow>[];
  redemptions_by_status: Record<DepositRedemptionStatus, DepositReconciliationUnitTotals>;
  manual_assertions: Unitless<DepositManualAssertionRow>[];
  broker_lines: Unitless<DepositBrokerLineRow>[];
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
  const rows = p.rows.map((r) => inUnit(r, unit));
  const redemptions = p.redemptions.map((r) => inUnit(r, unit));
  const byMonth = new Map<string, DepositReconciliationUnitByMonth>();
  for (const r of rows) {
    const month = monthKeyFromYmd(r.occurred_on) ?? r.occurred_on.slice(0, 7);
    let pt = byMonth.get(month);
    if (!pt) {
      pt = {
        month,
        linked: 0,
        resolved_tax_refund: 0,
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
  "linked",
];

const REDEMPTION_SECTION_ORDER: readonly DepositRedemptionStatus[] = [
  "unlinked_for_person",
  "unlinked_checking_present",
  "unlinked_no_checking_source",
  "resolved_internal_transfer",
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

export type DepositReconciliationPagePayload = {
  unit: string;
  deposits: {
    count: number;
    total: number | null;
    sections: DepositReconciliationSection<DepositReconciliationStatus, Unitless<DepositReconciliationRow>>[];
    by_month: DepositReconciliationMonthStatuses[];
  };
  redemptions: {
    count: number;
    total: number | null;
    sections: DepositReconciliationSection<DepositRedemptionStatus, Unitless<DepositRedemptionRow>>[];
  };
  /** The checking outflows marked as deposits that found no deposit, and how many found theirs. */
  manual_assertions: {
    count: number;
    total: number | null;
    linked_count: number;
    months: DepositReconciliationMonth<Unitless<DepositManualAssertionRow>>[];
  };
  /** The bank lines that name a broker and have no movement of it. Credits and debits: they have no total. */
  broker_lines: { count: number; months: Omit<DepositReconciliationMonth<Unitless<DepositBrokerLineRow>>, "total">[] };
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
    broker_lines: {
      count: p.broker_lines.length,
      months: reconciliationMonths(p.broker_lines).map(({ month, rows }) => ({ month, rows })),
    },
    fx_conversion_error: p.fx_conversion_error,
    fx_conversion_warnings: p.fx_conversion_warnings,
  };
}
