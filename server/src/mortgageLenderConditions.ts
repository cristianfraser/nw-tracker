/**
 * The readings of a lender's portal that no loan on file takes yet (`mortgage_lender_readings`,
 * migration 512; written and applied by `mortgageLenderReadings.ts`), and the condition that asks for
 * the loan:
 *
 * `mortgage-lender-waiting:<lender>:<credit>`: a lender's documents (receipts, prepayment
 * simulations, portal readings) are of a mortgage the app does not have, or whose ledger they do not
 * fit. Resolved by the first sync that finds their loan.
 *
 * `mortgage-fill-stopped:<loan>`: the loan is known, and its ledger cannot take every cuota of its
 * lender's readings yet: the reason `mortgageLenderReadings.ts` wrote on them says what a person has to
 * confirm or type (`loanFillForward.ts`). Resolved by the first sync after the readings are taken.
 */
import { accountProfile } from "./accountProfile.js";
import { propertyLoanPairsWithLoan } from "./accountRoles.js";
import { openAppMessageKeys, raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { chileCalendarAddDays, chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";
import { isRefusedCredit, loanOfLenderCredit } from "./loanLenderCredits.js";
import { factsOfCredit, fieldNames, missingRequiredFields } from "./mortgageWaitingReadings.js";

const KEY_PREFIX = "mortgage-lender-waiting:";
const STOPPED_PREFIX = "mortgage-fill-stopped:";
/** A mortgage whose lender last mailed longer ago than this is a finished one: nobody has to add it. */
const RECENT_DOCUMENT_DAYS = 366;

export function mortgageLenderWaitingConditionKey(lender: string, creditNumber: string): string {
  return `${KEY_PREFIX}${lender}:${creditNumber}`;
}

export function mortgageFillStoppedConditionKey(loanAccountId: number): string {
  return `${STOPPED_PREFIX}${loanAccountId}`;
}

export const NO_LOAN_ON_FILE =
  "Documents of a mortgage are on file, and no loan in the app is it. They are kept. " +
  "In Control panel > Accounts > «New property», create the property and its loan: the documents then fill in what they state.";

type WaitingCredit = { lender: string; credit_number: string; reason: string };

const readingReasons = (): WaitingCredit[] =>
  db.prepare(`SELECT lender, credit_number, waiting_reason AS reason FROM mortgage_lender_readings WHERE applied_at IS NULL ORDER BY julianday(read_at), id`).all() as WaitingCredit[];

/** The credits whose documents wait for a loan, by condition key, each with why. */
function waitingCredits(todayYmd: string): Map<string, WaitingCredit> {
  const waiting = readingReasons().filter((w) => loanOfLenderCredit(w.lender, w.credit_number) == null);
  const byCredit = new Map<string, WaitingCredit>();
  const loans = propertyLoanPairsWithLoan().map((p) => p.loanAccountId);
  const mailed = db
    .prepare(
      `SELECT DISTINCT lender, credit_number FROM (
         SELECT lender, credit_number, paid_on AS day FROM mortgage_payment_receipts
         UNION ALL SELECT lender, credit_number, quoted_on FROM mortgage_prepayment_simulations
       ) WHERE day >= ?`
    )
    .all(chileCalendarAddDays(todayYmd, -RECENT_DOCUMENT_DAYS)) as { lender: string; credit_number: string }[];
  // A loan by hand that no reading has named yet takes the receipts and simulations as they are, unless a person said the credit is not its.
  const forNone = mailed.filter((m) => loans.every((id) => isRefusedCredit(id, m.lender, m.credit_number)));
  for (const m of forNone) byCredit.set(mortgageLenderWaitingConditionKey(m.lender, m.credit_number), { ...m, reason: NO_LOAN_ON_FILE });
  // The newest reading's reason is the one that holds.
  for (const w of waiting) byCredit.set(mortgageLenderWaitingConditionKey(w.lender, w.credit_number), w);
  return byCredit;
}

/** The credits whose documents wait for a loan the app does not have: what the open conditions report, read from the documents. */
export function creditsWaitingForLoan(todayYmd: string): { lender: string; credit_number: string }[] {
  return [...waitingCredits(todayYmd).values()].map(({ lender, credit_number }) => ({ lender, credit_number }));
}

/** What the documents of a waiting credit do not state and a person has to give, by name. */
function stillNeeded(c: WaitingCredit): string {
  const missing = missingRequiredFields(factsOfCredit(c.lender, c.credit_number));
  return missing.length === 0 ? "" : ` The documents do not state: ${fieldNames(missing)}.`;
}

export function settleMortgageLenderConditions(todayYmd: string = chileCalendarTodayYmd()): void {
  const byCredit = waitingCredits(todayYmd);
  for (const [key, c] of byCredit) raiseConditionOnce(key, `Mortgage documents waiting for their loan: ${c.lender}`, c.reason + stillNeeded(c));
  for (const key of openAppMessageKeys(KEY_PREFIX)) if (!byCredit.has(key)) resolveAppMessages(key);
  const stopped = new Map(
    readingReasons().flatMap((w) => {
      const loanId = loanOfLenderCredit(w.lender, w.credit_number);
      return loanId == null ? [] : [[mortgageFillStoppedConditionKey(loanId), { ...w, loanId }] as const];
    })
  );
  for (const [key, w] of stopped) raiseConditionOnce(key, `Mortgage payments waiting: ${accountProfile(w.loanId).name}`, w.reason);
  for (const key of openAppMessageKeys(STOPPED_PREFIX)) if (!stopped.has(key)) resolveAppMessages(key);
}
