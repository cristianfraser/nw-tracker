import { minorAmountSql } from "./moneySql.js";
import { BROKER_SETTLEMENT_WINDOW_DAYS } from "./brokerAdapter.js";
import { brokerPrintedOn, lineMayBeOf } from "./brokerBankLines.js";
import { movementExplained } from "./brokerMoneyLines.js";
import { releaseContestedLines, type ReleasedArrivals, type StatedSearch } from "./brokerLineRelease.js";
import { retiroLineDays } from "./brokerMailTransfers.js";
import { HOME_CURRENCY, currencyMinorDigits } from "./displayUnits.js";
import { BANK_POSTED_ON_SQL, BANK_POSTING_JOIN_SQL, bankPostedOn, recordBankPosting } from "./movementBankPostings.js";
import { db } from "./db.js";
import { movementNotHistoryGapSql } from "./bankHistoryGaps.js";
import { fintualGoalAccountsNamed } from "./fintualNamedGoals.js";
import { groupsThatFit } from "./matching/groupsThatFit.js";
import { listMovementBalanceCashAccountIds } from "./movementBalanceCashAccounts.js";
import { mirrorEligibleInflowsOf } from "./movementMirrorPairs.js";
import { promoteSingleLegToTransfer } from "./movementWrites.js";
import { brokerLineVerdicts } from "./matching/brokerLineVerdicts.js";
import { chileCalendarAddDays } from "./chileDate.js";
import { daysBetweenIso, normalizeAccountNumber } from "nw-tracker-contracts";

/**
 * Pair a Fintual «Pagamos tu retiro» e-mail with the bank credit it produced, in the account the
 * mail names (the corriente or the cuenta vista).
 *
 * The e-mail confirms one side of a wire and the checking importer brings the other; exactly ONE
 * ledger row must ever exist for the event. The e-mail carries an exact amount, an exact date and
 * the goal it came from — stronger evidence than the generic mirror-pair matcher usually has — so
 * both arrival orders resolve unattended (fintualEmailImport):
 *
 *   - Credit first (mail fetched after the nightly import): the credit is PROMOTED IN PLACE into
 *     the transfer — `account_id` cleared, `from`/`to` set — keeping the movement id and making a
 *     second row structurally impossible.
 *   - Mail first (retiro paid in the morning; the daily xlsx only arrives with the daily run): the transfer
 *     is SYNTHESIZED from the mail, and the bank document that lists the credit decides it by the same
 *     verdict (`transferLegAssignment.ts`), stamping the confirmation in
 *     `fintual_synthetic_retiro_transfers` (see fintualSyntheticRetiros.ts). Credits
 *     that only together are the retiro take its place (`fintualSplitRetiros.ts`).
 */

/**
 * How far AFTER the e-mail's payment date the bank credit may post. The window is one-sided:
 * «Pagamos tu retiro» is dated the day the money left the fund, and a wire can post that day
 * or later (14:00 cutoff → next workday), never earlier. A symmetric window let the 2026-09-01
 * $5x.xxx retiro hijack an unrelated $5x.xxx credit dated 2026-08-28 — the real Fintual leg
 * was not imported yet, so the earlier row was the only candidate and got rewritten in place.
 */
export const WITHDRAWAL_PAIR_WINDOW_DAYS = BROKER_SETTLEMENT_WINDOW_DAYS;

/**
 * The Fintual goal account a mail's goal name means: the one account of that name, declared or
 * known by name (`fintualNamedGoals.ts`). Null when none carries it, and when two do.
 */
export function fintualGoalAccountId(goalName: string): number | null {
  const named = fintualGoalAccountsNamed(goalName);
  return named.length === 1 ? (named[0] ?? null) : null;
}

export type CheckingCreditMatch = { id: number; occurred_on: string };

export type RetiroDestination = { account_id: number } | { unstated: true; requires_manual: string } | { requires_manual: string };

/**
 * The account a retiro's pesos landed in: the one account number its mail prints
 * (`bank_account_numbers`, pesos, compared without punctuation or leading zeros). A mail that
 * prints none (`unstated`) is never guessed to be the corriente: it takes the credit only the bank's documents leave
 * for it ({@link matchRetiroCredits}), else it is for a person, like a number no account declares.
 */
export function retiroDestinationAccount(destinationAccount: string | null | undefined): RetiroDestination {
  if (!destinationAccount) {
    return { unstated: true, requires_manual: "the e-mail names no destination account — link it in /panel/mirror-pairs" };
  }
  const wanted = normalizeAccountNumber(destinationAccount);
  const rows = db
    .prepare(`SELECT account_id, number FROM bank_account_numbers WHERE currency = 'clp'`)
    .all() as { account_id: number; number: string }[];
  const hits = [...new Set(rows.filter((r) => normalizeAccountNumber(r.number) === wanted).map((r) => r.account_id))];
  if (hits.length === 0) {
    return { requires_manual: `destination account ${destinationAccount} is not in bank_account_numbers — declare it or link the retiro by hand` };
  }
  if (hits.length > 1) {
    return { requires_manual: `destination account ${destinationAccount} is declared for ${hits.length} accounts` };
  }
  return { account_id: hits[0]! };
}

/**
 * A retiro looking for its credit: `from` says which goal's it is, so two of one goal are interchangeable. `account_id`
 * null: its mail does not say which account it was paid into. `waits_for_person`: it takes no credit, but one may be its.
 */
export type RetiroCreditQuery = { account_id: number | null; amount: number; paid_on: string; from: string | number; message_id: string; waits_for_person?: true };

const accountsOf = (q: RetiroCreditQuery): readonly number[] => (q.account_id != null ? [q.account_id] : listMovementBalanceCashAccountIds());
const roleOf = (q: RetiroCreditQuery) => (q.waits_for_person ? ("rival" as const) : q.account_id == null ? ("only_way" as const) : undefined);

const pesoCoins = (amount: number): number => Math.round(amount * 10 ** currencyMinorDigits(HOME_CURRENCY));

/**
 * The plain credits of an account a retiro may be: never a refund, a salary, one a person filed as income or linked
 * to another withdrawal, or a history gap's entry. What a line prints explains the rest (`brokerMoneyLines.ts`).
 */
function unpairedCredits(accountId: number): { id: number; day: string; occurred_on: string; signed_coins: number }[] {
  const refunds = new Set(db.prepare(`SELECT m.id FROM flow_refunds r JOIN movements m ON m.flow_id = r.flow_id`).pluck().all() as number[]);
  return mirrorEligibleInflowsOf(accountId)
    .filter((c) => c.currency === HOME_CURRENCY && !refunds.has(c.id))
    .map((c) => ({ id: c.id, day: c.line_day, occurred_on: c.occurred_on, signed_coins: pesoCoins(c.amount) }));
}

/**
 * Takes back the matches the retiros of a send would not make together (`brokerLineRelease.ts`); returns how many.
 * `unplaced`: the paid retiros of the send whose mail names no destination account, matched or not: a credit of another
 * account contests one too.
 */
export function releaseContestedRetiros(queries: readonly RetiroCreditQuery[], messageIds: ReadonlySet<string>, unplaced: readonly { message_id: string; paid_on: string }[], released: ReleasedArrivals): number {
  const everywhere = listMovementBalanceCashAccountIds();
  const stated = new Map(unplaced.map((u): [string, StatedSearch] => [u.message_id, { mail_day: u.paid_on, ...retiroLineDays(u.paid_on), account_ids: everywhere, role: "only_way" }]));
  const looking = queries.map((q) => ({
    message_id: q.message_id,
    mail_day: q.paid_on,
    ...retiroLineDays(q.paid_on),
    signed_coins: pesoCoins(q.amount),
    account_ids: accountsOf(q),
    kind: q.from,
    role: roleOf(q),
  }));
  return releaseContestedLines({ broker: "fintual", side: "in", looking, messageIds, stated, plain: unpairedCredits, released });
}

/**
 * For each retiro of a batch (null: not one looking), its credit among the unpaired ones of its pesos
 * dated on or after the payment day, within {@link WITHDRAWAL_PAIR_WINDOW_DAYS}: one to one, by the verdict
 * of `matching/brokerLineVerdicts.ts` (the credits that print Fintual first). "ambiguous": the
 * batch cannot say which. Null: none fits.
 *
 * Single-leg rows only: a row that is already a transfer has been attributed, and re-promoting it would
 * rewrite a real relationship. A credit dated before the payment day cannot be this retiro's money.
 */
export function matchRetiroCredits(queries: readonly (RetiroCreditQuery | null)[]): ((CheckingCreditMatch & { account_id: number }) | "ambiguous" | null)[] {
  const creditsOf = new Map([...new Set(queries.flatMap((q) => (q == null ? [] : accountsOf(q))))].map((id) => [id, unpairedCredits(id).map((c) => ({ ...c, account_id: id }))]));
  const explained = movementExplained();
  const candidates = queries.map((q) =>
    q == null
      ? null
      : accountsOf(q)
          .flatMap((id) => creditsOf.get(id) ?? [])
          .filter((c) => c.signed_coins === pesoCoins(q.amount) && c.day >= q.paid_on && c.day <= retiroLineDays(q.paid_on).last_day && !explained(c.id))
          .map(({ id, day, occurred_on, account_id }) => ({ row: { id, day, occurred_on, account_id }, printed: brokerPrintedOn(id) }))
          .filter(({ printed }) => lineMayBeOf(printed, "fintual"))
          .map(({ row, printed }) => ({ ...row, named: printed != null, distance: Math.abs(daysBetweenIso(q.paid_on, row.day)) }))
  );
  const seekers = queries.map((q, i) => (q == null ? null : { candidates: candidates[i] ?? [], kind: q.from, mail_day: q.paid_on, message_id: q.message_id, role: roleOf(q) }));
  return brokerLineVerdicts(seekers).map((verdict, i) => {
    if (verdict == null) return null;
    if ("ambiguous" in verdict) return "ambiguous";
    const mine = candidates[i]?.find((c) => c.id === verdict.line);
    if (mine == null) throw new Error(`retiro matched to credit ${verdict.line}, which was not offered`);
    return { id: mine.id, occurred_on: mine.occurred_on, account_id: mine.account_id };
  });
}

export type SplitCredit = CheckingCreditMatch & { amount: number };

/**
 * The credits of one bank day on `accountId` that add up to a retiro the bank received in parts, within the
 * same window as a single credit. With `fromAccountId`, the transfers from that goal already on file
 * instead of unpaired credits. Two groups that add up are ambiguous.
 */
export function findSplitBankCredits(accountId: number, amountClp: number, paidOn: string, fromAccountId?: number): SplitCredit[] | "ambiguous" | null {
  const legs =
    fromAccountId == null
      ? `m.account_id = ? AND m.from_account_id IS NULL AND m.to_account_id IS NULL AND m.amount_minor > 0`
      : `m.to_account_id = ? AND m.from_account_id = ?`;
  const rows = db
    .prepare(
      `SELECT m.id, m.occurred_on, ${BANK_POSTED_ON_SQL} AS bank_day, ${minorAmountSql("m.amount_minor", "m.currency")} AS amount
       FROM movements m ${BANK_POSTING_JOIN_SQL}
       WHERE ${legs} AND ${movementNotHistoryGapSql("m")} AND m.currency = 'clp' AND ${BANK_POSTED_ON_SQL} BETWEEN ? AND ?
       ORDER BY bank_day, m.id`
    )
    .all(accountId, accountId, ...(fromAccountId == null ? [] : [fromAccountId]), paidOn, chileCalendarAddDays(paidOn, WITHDRAWAL_PAIR_WINDOW_DAYS)) as (SplitCredit & { bank_day: string })[];
  const wanted = Math.round(amountClp);
  const groups: SplitCredit[][] = [];
  for (const day of new Set(rows.map((r) => r.bank_day))) {
    const credits = rows.filter((r) => r.bank_day === day && Math.round(r.amount) < wanted);
    groups.push(...groupsThatFit(credits, (group) => group.reduce((sum, c) => sum + Math.round(c.amount), 0) === wanted));
  }
  if (groups.length === 0) return null;
  const explained = movementExplained();
  const free = fromAccountId == null ? new Set(unpairedCredits(accountId).flatMap((c) => (explained(c.id) ? [] : [c.id]))) : null;
  const open = free == null ? groups : groups.filter((group) => group.every((c) => free.has(c.id)));
  if (open.length <= 1 || fromAccountId != null) return open.length > 1 ? "ambiguous" : (open[0] ?? null);
  // Several groups of credits: the ones made only of credits that print Fintual go first, as for a single credit.
  const named = open.filter((group) => group.every((c) => brokerPrintedOn(c.id) === "fintual"));
  return named.length === 1 ? named[0]! : "ambiguous";
}

/** A retiro's cuotas shared over its credits by their pesos, to the four decimals cuotas have; the last takes the rest. */
function splitUnits(units: string | null, amounts: readonly number[]): (string | null)[] {
  if (units == null) return amounts.map(() => null);
  const all = Math.round(Number(units) * 1e4);
  const total = amounts.reduce((sum, a) => sum + a, 0);
  let left = all;
  return amounts.map((a, i) => {
    const part = i === amounts.length - 1 ? left : Math.round((all * a) / total);
    left -= part;
    return (part / 1e4).toFixed(4);
  });
}

/**
 * Turn the bank credit on `toAccountId` into a Fintual → that account transfer, in place.
 *
 * `occurredOn` lets the caller re-date the row to the e-mail's payment date — the day the money
 * really moved — when the credit carries the bank's next-workday posting date (post-14:00 wires).
 * The planner only picks that date when the cartola/xlsx re-import dedupe window still reaches it
 * and no month boundary is crossed; pass null to keep the credit's own date.
 */
export function promoteBankCreditToTransfer(
  movementId: number,
  fromAccountId: number,
  toAccountId: number,
  note: string | null,
  unitsDelta: string | null = null,
  occurredOn: string | null = null
): void {
  const before = db.prepare(`SELECT occurred_on FROM movements WHERE id = ?`).get(movementId) as
    | { occurred_on: string }
    | undefined;
  // The bank's day for the credit: its posting row when the daily import already stored it on
  // an earlier day (a post-cutoff row), else its date.
  const bankDay = before ? bankPostedOn(movementId, toAccountId) : null;
  const promoted = promoteSingleLegToTransfer(movementId, {
    fromAccountId,
    toAccountId,
    note,
    evidence: "kept",
    unitsDelta,
    occurredOn,
  });
  if (!promoted) {
    throw new Error(`Movement ${movementId} was not an unpaired single-leg row — not promoted`);
  }
  // The credit was the bank's listing: when the mail moves it to the payment day, its bank date
  // stays as the transfer's posting day on that account (the cartola files it there).
  recordBankPosting(movementId, toAccountId, bankDay!);
}

/**
 * A retiro the bank received in parts ({@link findSplitBankCredits}): each credit becomes a transfer of
 * its pesos and its share of the cuotas. Returns the movement that stands for the retiro, the first.
 */
export function promoteSplitCredits(
  parts: readonly SplitCredit[],
  t: { fromAccountId: number; toAccountId: number; note: string | null; units: string | null; occurredOn: string }
): number {
  const units = splitUnits(t.units, parts.map((c) => c.amount));
  parts.forEach((c, i) => promoteBankCreditToTransfer(c.id, t.fromAccountId, t.toAccountId, t.note, units[i]!, t.occurredOn));
  return parts[0]!.id;
}
