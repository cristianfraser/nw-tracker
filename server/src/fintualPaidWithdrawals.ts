/**
 * The withdrawals Fintual's mails say were paid into a bank account, kept as each mail states them
 * (`fintual_paid_withdrawals`), so that a bank document read after the mail finds their credits by itself: the broker's
 * mails are sent again only on a full run or with a new mail, and until then the money stood as income of its own.
 *
 * Every send restates the rows of its mails, and every bank document of a peso account ends by judging all of them with
 * the verdict a send gives them ({@link retryPaidWithdrawals}): a withdrawal that waited takes the one credit that can be
 * nothing else, and one paired while a second credit was not on file gives its credit back. Nothing here decides a pairing.
 */
import { fromMinorIn, toMinorIn } from "./displayUnits.js";
import { settleCashOpeningsOfBroker } from "./cashOpeningBalances.js";
import { reportCashOpenings } from "./cashOpeningCondition.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";
import type { BrokerNotification } from "nw-tracker-contracts";
import { recordUnbookedCash, unbookedCashOfMails } from "./brokerUnbookedCash.js";
import { notificationChileYmd, notificationEventYmd } from "./brokerNotifications.js";
import { applyFintualEmailMovementsWithIds, settleAndPlanFintualMails } from "./fintualEmailImport.js";
import type { FintualPlannedMovement } from "./fintualPlannedMovement.js";
import { judgeOverdueRetiros } from "./fintualSplitRetiros.js";
import { recordMovementEventTime } from "./movementEventTimes.js";
import { movementWrite } from "./movementWrites.js";
import { applyFintualPendingArrivals } from "./pendingArrivals.js";
import { reportUnlistedRetiros } from "./retiroUnlistedCondition.js";
import { settleFundSales } from "./fintualFundSales.js";
import { settleStateBonuses } from "./stateBonuses.js";

type StoredWithdrawal = {
  message_id: string;
  occurred_at: string;
  subject: string;
  kind: "withdrawal_paid" | "cash_returned";
  goal_name: string | null;
  goal_apv_regime: "a" | "b" | null;
  amount_minor: number;
  currency: string;
  units: string | null;
  destination_account: string | null;
  executed_on: string | null;
};

const COLUMNS = ["message_id", "occurred_at", "subject", "kind", "goal_name", "goal_apv_regime", "amount_minor", "currency", "units", "destination_account", "executed_on"] as const;
const selAll = db.prepare(`SELECT ${COLUMNS.join(", ")} FROM fintual_paid_withdrawals ORDER BY occurred_at, message_id`);
const delOne = db.prepare(`DELETE FROM fintual_paid_withdrawals WHERE message_id = ?`);
const upsert = db.prepare(
  `INSERT INTO fintual_paid_withdrawals (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map((c) => `@${c}`).join(", ")})
   ON CONFLICT (message_id) DO UPDATE SET ${COLUMNS.slice(1).map((c) => `${c} = excluded.${c}`).join(", ")}
   WHERE ${COLUMNS.slice(1).map((c) => `${c} IS NOT excluded.${c}`).join(" OR ")}`
);

const paidToABank = (n: BrokerNotification): boolean => n.kind === "cash_returned" || (n.kind === "withdrawal_paid" && n.paid_to !== "broker_balance");

/** What the mails of a send say was paid into a bank account, in place of what the same mails said before. */
export function recordPaidWithdrawals(notifications: readonly BrokerNotification[]): void {
  for (const n of notifications) {
    if (!paidToABank(n) || n.amount == null || n.currency == null) {
      delOne.run(n.message_id);
      continue;
    }
    upsert.run({
      message_id: n.message_id,
      occurred_at: n.occurred_at,
      subject: n.subject,
      kind: n.kind,
      goal_name: n.goal_name,
      goal_apv_regime: n.goal_apv_regime ?? null,
      amount_minor: toMinorIn(n.amount, n.currency),
      currency: n.currency,
      units: n.units,
      destination_account: n.destination_account ?? null,
      executed_on: n.executed_on ?? null,
    });
  }
}

function asMailed(r: StoredWithdrawal): BrokerNotification {
  const { amount_minor, ...stated } = r;
  return {
    ...stated,
    amount: fromMinorIn(amount_minor, r.currency),
    paid_to: r.kind === "withdrawal_paid" ? "bank" : null,
    ticker: null,
    fund_name: null,
    gross_amount: null,
    price: null,
    clp_amount: null,
  };
}

/** Stamps each movement with the time its mail was sent, which orders it within its day; returns how many were new. */
export function stampMailTimes(planned: readonly FintualPlannedMovement[], movementIds: readonly (number | null)[]): number {
  let stamped = 0;
  for (const [index, { source }] of planned.entries()) {
    const movementId = movementIds[index];
    // A mail read for a day it prints, not its own, says nothing of the order within that day.
    if (movementId == null || notificationEventYmd(source) !== notificationChileYmd(source)) continue;
    if (recordMovementEventTime(movementId, source.occurred_at, "broker_mail", source.message_id)) stamped += 1;
  }
  return stamped;
}

/**
 * Judges every paid withdrawal on file against the bank's credits as they are now, as a send of their mails would.
 * Call it at the end of whatever writes a peso account's lines from a bank document; it writes only what changed.
 */
export function retryPaidWithdrawals(): void {
  // Which deposits of an APV nobody's bank paid is read off the same documents.
  settleStateBonuses();
  const mails = (selAll.all() as StoredWithdrawal[]).map(asMailed);
  if (mails.length === 0) return;
  movementWrite(() =>
    db.transaction(() => {
      const { planned } = settleAndPlanFintualMails(mails);
      const { movement_ids } = applyFintualEmailMovementsWithIds(planned);
      recordUnbookedCash("fintual", "mail", new Set(mails.map((n) => n.message_id)), unbookedCashOfMails(planned));
      stampMailTimes(planned, movement_ids);
      const today = chileCalendarTodayYmd();
      applyFintualPendingArrivals(
        [],
        movement_ids.flatMap((id, i) => (id != null && planned[i]?.source.kind === "withdrawal_paid" ? [id] : [])),
        today
      );
      reportUnlistedRetiros(judgeOverdueRetiros(today).unlisted);
      settleFundSales();
      settleCashOpeningsOfBroker("fintual");
      reportCashOpenings(["fintual"]);
    })()
  );
}
