/**
 * The unemployment fund's payments, as the owner's bank lists them: a credit whose printed RUT is one of
 * the fund's (`unemployment_fund_bank_identities` against `bank_row_counterparts`) is money that left the
 * fund's account, so the bank's row becomes that transfer in place, on its own day. The statement that
 * prints the withdrawal comes months later and only confirms it (`unemploymentFundStatementPlan.ts`);
 * the certificate of contributions never prints one.
 *
 * - **The printed RUT decides, never amount and day.** Two equal payments are two payments. A credit stays
 *   as it is, for a person, when the account already holds a withdrawal of its pesos about that day (the
 *   two may be one: a mirror pair, until a person refuses it), or when something is filed on the row that a
 *   transfer would contradict. One a person marked as income, or that a link explains, is that (`mirrorEligibleInflowsOf`).
 * - **No account is made from a bank row.** With none the credit waits, and the documents that create the
 *   account pick it up.
 * - **A payment the bank lists a few days after a statement closed is that statement's** when it is what the
 *   statement's withdrawals lack: the money left the fund by the closing, and the bank's day stays as the
 *   posting.
 *
 * `afcCertImport.ts` derives the account again after a claim (`settleUnemploymentFundPayments`).
 */
import { addDaysIso, daysBetweenIso } from "nw-tracker-contracts/formats/dates";
import { AFC_CIC_SERIES_KEY } from "./afcCicSeries.js";
import { raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { bankDocumentsCover } from "./bankDataCoverage.js";
import { appFiledCategorySql, CHECKING_INTERNAL_TRANSFER_CC_EXPENSE_SLUG } from "./ccExpenseCategories.js";
import { db } from "./db.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import { fundUnitClpOnOrBefore } from "./fundUnitDaily.js";
import { MATCH_WINDOWS } from "./matching/windows.js";
import { minorAmountSql } from "./moneySql.js";
import { bankPostedOn, redateMovementKeepingBankDay } from "./movementBankPostings.js";
import { mirrorEligibleInflowsOf } from "./movementMirrorPairs.js";
import { movementRecordsNaming, promoteSingleLegToTransfer } from "./movementWrites.js";
import { planStatementIntervals, withdrawalNotOnFile, type StatementInterval } from "./unemploymentFundStatementPlan.js";
import { unemploymentFundBankRowIds } from "./unemploymentFundBankRows.js";
import { outflowsOnFile, storedStatements, unemploymentFundHoldsUnits, type OutflowRow } from "./unemploymentFundStatements.js";

export const UNEMPLOYMENT_FUND_PAYMENTS_WAITING_KEY = "unemployment-fund-payments-waiting";
export const UNEMPLOYMENT_FUND_WITHDRAWALS_DIFFER_KEY = "unemployment-fund-withdrawals-differ";

const POSTING_DAYS = MATCH_WINDOWS.broker_settlement.daysAfter;

type Credit = { id: number; account_id: number; occurred_on: string; amount: number };
type WaitingCredit = Credit & { reason: string };

/** The fund's credits that are still the bank's own row, less the ones a person or a link says are something else. */
function unclaimedCredits(): Credit[] {
  const rows = db
    .prepare(
      `SELECT m.id, m.account_id, m.occurred_on, ${minorAmountSql("m.amount_minor", "m.currency")} AS amount FROM movements m
        WHERE m.account_id IS NOT NULL AND m.amount_minor > 0 AND m.id IN (SELECT value FROM json_each(?)) ORDER BY m.occurred_on, m.id`
    )
    .all(JSON.stringify([...unemploymentFundBankRowIds()])) as Credit[];
  const eligible = new Set([...new Set(rows.map((r) => r.account_id))].flatMap((id) => mirrorEligibleInflowsOf(id).map((l) => l.id)));
  return rows.filter((r) => eligible.has(r.id));
}

/** What a transfer would contradict or lose of what is filed on the row; notes and «not income» stay with it. */
function filedAs(movementId: number): string | null {
  const flowId = movementFlowId(movementId);
  const has = (sql: string, ...more: unknown[]) => db.prepare(sql).get(flowId, ...more) !== undefined;
  if (has(`SELECT 1 FROM flow_categories f JOIN cc_expense_categories c ON c.id = f.category_id WHERE f.flow_id = ? AND c.slug <> ? AND NOT ${appFiledCategorySql("f")}`, CHECKING_INTERNAL_TRANSFER_CC_EXPENSE_SLUG)) return "a category is filed on it";
  if (has(`SELECT 1 FROM flow_parts WHERE flow_id = ?`)) return "it is split into pieces";
  if (has(`SELECT 1 FROM flow_refunds WHERE flow_id = ?`) || has(`SELECT 1 FROM card_refund_links WHERE flow_id = ?`)) return "it is marked as a refund";
  if (has(`SELECT 1 FROM flow_links WHERE flow_id = ?`)) return "it is linked to something else";
  // A transfer mail's pairing is rebuilt on every settle.
  const named = movementRecordsNaming(movementId).filter((t) => t !== "movement_transfer_notices");
  return named.length > 0 ? `another record names it (${named.join(", ")})` : null;
}

/** Whether an outflow on file is known not to be credit `c`: the pair was refused, or it already is another bank credit's transfer. */
function knownToBeAnother(o: OutflowRow, c: Credit): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM movement_mirror_pair_rejections WHERE out_movement_id = @o AND in_movement_id = @c
         UNION ALL SELECT 1 FROM movement_mirror_merges WHERE transfer_movement_id = @o AND in_movement_id IS NOT NULL`
      )
      .get({ o: o.id, c: c.id }) !== undefined
  );
}

function whyWaiting(c: Credit, accountId: number, outflows: readonly OutflowRow[], printed: ReadonlySet<number>): string | null {
  const rivals = outflows.filter((o) => !printed.has(o.id) && o.amount === c.amount && Math.abs(daysBetweenIso(o.day, c.occurred_on)) <= MATCH_WINDOWS.mirror_pair.daysAfter && !knownToBeAnother(o, c));
  if (rivals.length > 0) {
    return `the fund's account already holds a withdrawal of the same pesos about that day (movement ${rivals.map((r) => r.id).join(", ")}): if they are one payment, pair the two in /panel/mirror-pairs or delete that movement; if they are two, refuse the pair there`;
  }
  const filed = filedAs(c.id);
  if (filed != null) return `${filed}: remove that if the money is a withdrawal from the fund's account`;
  if (unemploymentFundHoldsUnits(accountId) && fundUnitClpOnOrBefore(AFC_CIC_SERIES_KEY, c.occurred_on) == null) return "no unit value of the fund is on file for that day";
  return null;
}

/** The payments' day moves to a closing whose statement lacks exactly that withdrawal ({@link claimUnemploymentFundPayments}). */
function redateToClosing(accountId: number, printed: ReadonlySet<number>): number {
  const facts = storedStatements(accountId);
  let moved = 0;
  for (let n = 0; ; n += 1) {
    const outflows = outflowsOnFile(accountId);
    const intervals = planStatementIntervals(facts, "closing", outflows);
    const i = intervals[n];
    if (i === undefined) return moved;
    const lacking = i.covered ? withdrawalNotOnFile(i) : 0;
    if (lacking === 0) continue;
    const after = intervals[n + 1];
    const late = outflows.filter((o) => printed.has(o.id) && o.day > i.to && o.day <= addDaysIso(i.to, POSTING_DAYS) && o.amount === lacking);
    const [payment] = late;
    if (late.length !== 1 || payment?.to_account_id == null) continue;
    // The next statement may print it as its own.
    if (after?.covered && payment.day <= after.to && after.paid - payment.amount < after.withdrawal) continue;
    redateMovementKeepingBankDay({ movementId: payment.id, accountId: payment.to_account_id, occurredOn: i.to, bankPostedOn: bankPostedOn(payment.id, payment.to_account_id) });
    moved += 1;
  }
}

/**
 * Makes the fund's credits the transfers they are, and says which wait (every one with no account). The
 * caller derives the account again when `claimed` or `redated` is not zero, then judges the statements
 * ({@link settleUnemploymentFundPaymentConditions}).
 */
export function claimUnemploymentFundPayments(accountId: number | null): { claimed: number; redated: number; waiting: WaitingCredit[] } {
  const waiting: WaitingCredit[] = [];
  let claimed = 0;
  const credits = unclaimedCredits();
  if (accountId === null) return { claimed, redated: 0, waiting: credits.map((c) => ({ ...c, reason: "the app has no account of the fund yet" })) };
  // A claim changes a row in place, so the ids stand for the whole run.
  const printed = unemploymentFundBankRowIds();
  const before = outflowsOnFile(accountId);
  for (const c of credits) {
    const reason = whyWaiting(c, accountId, before, printed);
    if (reason != null) {
      waiting.push({ ...c, reason });
      continue;
    }
    const { note } = db.prepare(`SELECT note FROM movements WHERE id = ?`).get(c.id) as { note: string | null };
    if (!promoteSingleLegToTransfer(c.id, { fromAccountId: accountId, toAccountId: c.account_id, note, evidence: "kept", unitsDelta: null, occurredOn: null })) {
      throw new Error(`unemployment fund payment: movement ${c.id} was not an unpaired single-leg row`);
    }
    claimed += 1;
    console.log(`unemployment fund payment of ${c.occurred_on}: movement ${c.id} is a transfer from account ${accountId} now`);
  }
  return { claimed, redated: redateToClosing(accountId, printed), waiting };
}

/** Why a stretch's payments are not the withdrawals its statements print; null when they agree or the bank has not answered yet. */
function difference(i: StatementInterval, outflows: readonly OutflowRow[]): string | null {
  if (!i.covered || i.paid === 0 || i.paid === i.withdrawal) return null;
  const paid = outflows.filter((o) => i.from != null && o.day > i.from && o.day <= i.to);
  if (i.withdrawal > i.paid) {
    const banks = [...new Set(paid.flatMap((o) => (o.to_account_id == null ? [] : [o.to_account_id])))];
    if (i.from != null && banks.some((id) => !bankDocumentsCover(id, addDaysIso(i.from!, 1), addDaysIso(i.to, POSTING_DAYS)))) return null;
  }
  return `- ${i.from} to ${i.to}: the statement prints $${i.withdrawal} taken out, the ledger holds $${i.paid} (movement ${paid.map((o) => o.id).join(", ")})`;
}

/** Raises or ends the two conditions from what stands now. Inside the importer's transaction, so a dry run raises nothing. */
export function settleUnemploymentFundPaymentConditions(accountId: number | null, waiting: readonly WaitingCredit[]): void {
  if (waiting.length === 0) resolveAppMessages(UNEMPLOYMENT_FUND_PAYMENTS_WAITING_KEY);
  else {
    raiseConditionOnce(
      UNEMPLOYMENT_FUND_PAYMENTS_WAITING_KEY,
      "AFC payments not taken from the AFC account",
      [
        `${waiting.length} payment(s) of the AFC in the bank are not a withdrawal from its account yet, and count as plain credits:`,
        ...waiting.map((c) => `- ${c.occurred_on}, $${c.amount} (movement ${c.id}): ${c.reason}`),
        ...(accountId === null ? ["The account is made from the AFC's documents: its mailed statements (npm run import:afc-cartolas -w nw-tracker-ingest) or the certificate of contributions (npm run import:afc-cert -w nw-tracker-ingest). The payments are picked up with it."] : []),
        "This ends by itself once none waits.",
      ].join("\n"),
      { jobId: null }
    );
  }
  const outflows = accountId === null ? [] : outflowsOnFile(accountId);
  const differences = accountId === null ? [] : planStatementIntervals(storedStatements(accountId), "closing", outflows).flatMap((i) => difference(i, outflows) ?? []);
  if (differences.length === 0) {
    resolveAppMessages(UNEMPLOYMENT_FUND_WITHDRAWALS_DIFFER_KEY);
    return;
  }
  raiseConditionOnce(
    UNEMPLOYMENT_FUND_WITHDRAWALS_DIFFER_KEY,
    "AFC withdrawals differ from its statement",
    [
      "The AFC's statement and the withdrawals on file do not add up:",
      ...differences,
      "The statement's balance is kept. When it prints more, the rest is booked as a withdrawal with no destination: it went to an account the app does not hold, or a bank document is missing. When it prints less, the AFC may have paid part from the solidarity fund, which was never in the account: that part is income, not a withdrawal.",
      "Correct the movements; this ends on the next bank or AFC import that finds them equal.",
    ].join("\n"),
    { jobId: null }
  );
}
