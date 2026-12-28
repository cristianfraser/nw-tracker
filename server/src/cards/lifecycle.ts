/**
 * Where a card master is in its life (docs/untangle-plan.md F10), derived once from its config and
 * statements and memoized on database state (`dbStateMemo`: dropped by any write and at the day
 * turn). One field, four states, in precedence order:
 *
 * - `superseded` — the card's statements and plans are tracked on its successor (config
 *   `superseded_target_last4`, the only source); it is not an operational master.
 * - `retired` — hidden from the Pasivos nav (config `nav_retired`); it stays a member of its group
 *   and keeps its charts. A retired card that still bills (cuotas outstanding) is still retired.
 * - `billing_stopped` — no facturación after its last statement ({@link cardStoppedBilling}).
 * - `active`.
 *
 * Each former notion reads its own part with its old truth table: the operational master list
 * ({@link cardSuperseded}), the Pasivos nav ({@link cardNavRetired}; a card that stopped billing
 * and owes nothing leaves it too, `cardIdleSettled` in `idleSettled.ts`), the detalle and every
 * open-month reader ({@link cardStoppedBilling}), the chart tail rule ({@link CARD_CHART_INACTIVE}:
 * no state hides a card's chart).
 */
import { accountInactiveByValuationTail } from "../accountValuationTailInactive.js";

import { liveCreditCardOutstanding } from "../ccInstallmentLedgerDb.js";
import { listCcStatementsForAccount } from "../ccStatementsDb.js";
import { chileCalendarTodayYmd } from "../chileDate.js";
import { db } from "../db.js";
import { dbStateMemo } from "../dbStateMemo.js";

import { cardHasBillingLedger } from "./billingLedger.js";
import { openReplacement } from "./cardReplacements.js";
import { planCount } from "./purchases.js";
import { cardPlanCurrencies } from "./cardCurrencies.js";
import { addCalendarMonths } from "nw-tracker-contracts";
import { billingMonthContainingPurchase } from "./facturacion.js";

export type CardLifecycle = "active" | "billing_stopped" | "retired" | "superseded";

const stmtConfigStatus = db.prepare(
  `SELECT nav_retired, superseded_target_last4 FROM credit_card_account_config WHERE account_id = ?`
);


function configStatus(accountId: number): { nav_retired: number; superseded_target_last4: string | null } | undefined {
  return stmtConfigStatus.get(accountId) as { nav_retired: number; superseded_target_last4: string | null } | undefined;
}

/** The successor plastic a superseded card is tracked on (config), if any. */
export function supersededTargetLast4(accountId: number): string | null {
  const target = String(configStatus(accountId)?.superseded_target_last4 ?? "").trim();
  return target || null;
}

/** The card is tracked on its successor: not an operational master. */
export function cardSuperseded(accountId: number): boolean {
  return supersededTargetLast4(accountId) != null;
}


/** The card is hidden from the Pasivos nav (historial and group charts remain). */
export function cardNavRetired(accountId: number): boolean {
  return configStatus(accountId)?.nav_retired === 1;
}

function lastImportedStatementBillingMonth(accountId: number): string | null {
  let last: string | null = null;
  for (const st of listCcStatementsForAccount(accountId)) {
    const bm = st.billing_month;
    if (!bm) continue;
    if (!last || bm.localeCompare(last) > 0) last = bm;
  }
  return last;
}

/**
 * The card stopped billing: detalle por mes shows no synthetic open months after it. Uses the
 * valuation tail of a card that had plans; otherwise a card with no outstanding plan whose last month on file
 * (statement or open bucket) is more than one facturación before today's, and nothing owed live.
 */
export function cardStoppedBilling(accountId: number): boolean {
  return dbStateMemo("card_lifecycle_stopped_billing", accountId, () => {
    // Its months go on, if at all, on the card that may have replaced it.
    if (openReplacement(accountId) != null) return true;
    // A card with OUTSTANDING installment plans is still billing (cuotas ongoing), even when
    // its projected valuation tail reaches zero at payoff. A ledger whose plans are all
    // settled (e.g. a superseded card) must fall through to the tail heuristic — otherwise
    // the open-month rollforward resurrects the last pre-settlement statement balance.
    if (planCount(accountId) > 0 && liveOutstandingInAnyStream(accountId) > 0) return false;
    // A card with no plan falls to nothing owed each time it is paid in full: its statements say whether it goes on,
    // unless its values were written apart from them.
    if ((planCount(accountId) > 0 || !cardHasBillingLedger(accountId)) && accountInactiveByValuationTail(accountId)) return true;

    const lastStatementMonth = lastImportedStatementBillingMonth(accountId);
    if (!lastStatementMonth) return false;

    // The facturación today belongs to (the bank's cycle), not the calendar month.
    const todayMonth = billingMonthContainingPurchase(accountId, chileCalendarTodayYmd());
    // One cycle of grace after the last month on file, for every issuer. A listing (feed or paste)
    // shows the current cycle as an open bucket only once something is charged in it: right after a
    // close an idle card has no bucket for the new cycle, and its just-closed facturación — the one
    // being paid now, its statement often still on the way — would otherwise read as a card that
    // stopped (no «Upcoming» row, owed framed on the previous close). An issuer without a
    // listing shows nothing of the current cycle at all: its statement simply has not closed yet.
    const lastExpected = addCalendarMonths(lastStatementMonth, 1);
    if (!todayMonth || todayMonth.localeCompare(lastExpected) <= 0) return false;

    return planCount(accountId) === 0 || liveOutstandingInAnyStream(accountId) === 0;
  });
}

/**
 * Whether any plan stream of the card still has cuotas to bill: the live cupo en cuotas of each
 * stream (`cardPlanCurrencies`; a plan is a contract in its statement's currency), the first that
 * owes something. Never a sum across currencies: only «something left» is read.
 */
function liveOutstandingInAnyStream(accountId: number): number {
  for (const currency of cardPlanCurrencies(accountId)) {
    const live = liveCreditCardOutstanding(accountId, currency) ?? 0;
    if (live !== 0) return live;
  }
  return 0;
}

/**
 * The card has a lane on the credit-card group page (`ccGroupLanes.ts`: a card that stopped
 * billing has none) — the rule the lanes apply and the one the nav states on the card's leaf
 * (`has_cc_lane`, `liabilityTree.ts`), so the pending lanes frame a row only for a card that gets one.
 */
export function cardHasGroupLane(accountId: number): boolean {
  return !cardStoppedBilling(accountId);
}

/** The card's state, in the precedence above. */
export function cardLifecycle(accountId: number): CardLifecycle {
  if (cardSuperseded(accountId)) return "superseded";
  if (cardNavRetired(accountId)) return "retired";
  return cardStoppedBilling(accountId) ? "billing_stopped" : "active";
}

/** The chart tail rule per state: a card's chart is never clipped (plan projections, retired cards). */
export const CARD_CHART_INACTIVE: Readonly<Record<CardLifecycle, false>> = {
  active: false,
  billing_stopped: false,
  retired: false,
  superseded: false,
};
