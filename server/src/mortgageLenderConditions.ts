/**
 * The readings of a lender's portal that no loan on file takes yet (`mortgage_lender_readings`,
 * migration 512; written and applied by `mortgageLenderReadings.ts`), and the condition that asks for
 * the loan:
 *
 * `mortgage-lender-waiting:<lender>:<credit>`: a lender's documents (receipts, prepayment
 * simulations, portal readings) are of a mortgage the app does not have, or whose ledger they do not
 * fit. Resolved by the first sync that finds their loan.
 */
import { mortgageLenderStatementKind, type MortgageLenderStatementPayload } from "nw-tracker-contracts";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { propertyLoanPairsWithLoan } from "./accountRoles.js";
import { openAppMessageKeys, raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { chileCalendarAddDays, chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";

const KEY_PREFIX = "mortgage-lender-waiting:";
/** A mortgage whose lender last mailed longer ago than this is a finished one: nobody has to add it. */
const RECENT_DOCUMENT_DAYS = 366;

export function mortgageLenderWaitingConditionKey(lender: string, creditNumber: string): string {
  return `${KEY_PREFIX}${lender}:${creditNumber}`;
}

export type WaitingLenderReading = { id: number; payload: MortgageLenderStatementPayload };

/** The waiting readings of a lender (of one credit of it), oldest first. */
export function waitingLenderReadings(lender: string, creditNumber: string | null = null): WaitingLenderReading[] {
  const rows = db
    .prepare(`SELECT id, payload_json FROM mortgage_lender_readings WHERE lender = @lender AND (@credit IS NULL OR credit_number = @credit)`)
    .all({ lender, credit: creditNumber }) as { id: number; payload_json: string }[];
  return rows
    .map((r) => ({ id: r.id, payload: parseJsonWith(mortgageLenderStatementKind.payload, r.payload_json, `mortgage_lender_readings ${r.id}`) }))
    .sort((a, b) => Date.parse(a.payload.read_at) - Date.parse(b.payload.read_at));
}

export const NO_LOAN_ON_FILE =
  "Documents of a mortgage are on file, and no loan in the app is it. They are kept. " +
  "In Control panel > Accounts > «New property», create the property and its loan: the documents then fill in what they state.";

type WaitingCredit = { lender: string; credit_number: string; reason: string };

/** The credits whose documents wait for a loan, by condition key, each with why. */
function waitingCredits(todayYmd: string): Map<string, WaitingCredit> {
  const waiting = db
    .prepare(`SELECT lender, credit_number, waiting_reason AS reason FROM mortgage_lender_readings ORDER BY read_at, id`)
    .all() as WaitingCredit[];
  const byCredit = new Map<string, WaitingCredit>();
  // A loan by hand that no reading has named yet takes the receipts and simulations as they are.
  if (propertyLoanPairsWithLoan().length === 0) {
    const mailed = db
      .prepare(
        `SELECT DISTINCT lender, credit_number FROM (
           SELECT lender, credit_number, paid_on AS day FROM mortgage_payment_receipts
           UNION ALL SELECT lender, credit_number, quoted_on FROM mortgage_prepayment_simulations
         ) WHERE day >= ?`
      )
      .all(chileCalendarAddDays(todayYmd, -RECENT_DOCUMENT_DAYS)) as { lender: string; credit_number: string }[];
    for (const m of mailed) byCredit.set(mortgageLenderWaitingConditionKey(m.lender, m.credit_number), { ...m, reason: NO_LOAN_ON_FILE });
  }
  // The newest reading's reason is the one that holds.
  for (const w of waiting) byCredit.set(mortgageLenderWaitingConditionKey(w.lender, w.credit_number), w);
  return byCredit;
}

/** Whether a lender's documents wait for a loan the app does not have: what the open conditions report, read from the documents. */
export function mortgageDocumentsWaiting(todayYmd: string): boolean {
  return waitingCredits(todayYmd).size > 0;
}

export function settleMortgageLenderConditions(todayYmd: string = chileCalendarTodayYmd()): void {
  const byCredit = waitingCredits(todayYmd);
  for (const [key, c] of byCredit) raiseConditionOnce(key, `Mortgage documents waiting for their loan: ${c.lender}`, c.reason);
  for (const key of openAppMessageKeys(KEY_PREFIX)) if (!byCredit.has(key)) resolveAppMessages(key);
}
