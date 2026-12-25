/**
 * A broker's deposit mail and the checking line that already books its money.
 *
 * «Your deposit arrived» says pesos left checking for the broker. When the bank's documents are on
 * file first (a first import reads years of cartolas before the broker's mail), checking already
 * lists that debit as a plain line: writing the transfer beside it would count the money twice, and
 * leaving the line alone would leave the broker's pesos without the deposit. So the line and the
 * mail are matched and the line becomes the transfer, in place (its id, amount and flow stay).
 *
 * The match is the mirror pairs' own rule with the mail standing for the inflow leg
 * (`movementMirrorPairs.ts`): the same outflows are eligible (`mirrorEligibleOutflowsOf`: never a
 * line a person filed as spending, a link already explains, a bank charge or a gap's entry), the
 * same pesos to the coin, the line on the mail's day or up to the pair window before it
 * (`mirrorPairDaysAllowed`). One more day range is the deposit's own, as before this module: a
 * line the bank dated after the mail, up to the adapter's `debitWindowEnd` (a wire after the
 * cutoff posts on the next bank day).
 *
 * One to one across the batch, the lines that print the broker first (`matching/brokerLineVerdicts.ts`): a
 * mail whose lines are not all taken (two equal debits in the window and one mail) is ambiguous: amount and
 * day cannot say which line it is, so it is left for a person, never chosen. One whose line a nearer mail
 * took is written from the mail, like one no line fits. A deposit written before its line was listed meets the same verdict from the bank's side
 * (`transferLegAssignment.ts`).
 * The match is remembered (`broker_deposit_mail_claims`), so the mail sent again is its movement's
 * duplicate wherever the transfer is dated.
 */
import { daysBetweenIso } from "nw-tracker-contracts";
import type { BrokerSlug } from "./brokerSlug.js";
import { brokerPrintedOn, lineMayBeOf } from "./brokerBankLines.js";
import { depositLineDays, recordDepositMailClaim, recordPromotedLine, transferDayOfLine } from "./brokerMailTransfers.js";
import { db } from "./db.js";
import { HOME_CURRENCY, currencyMinorDigits } from "./displayUnits.js";
import { brokerLineVerdicts } from "./matching/brokerLineVerdicts.js";
import { bankPostedOn, recordBankPosting } from "./movementBankPostings.js";
import { mirrorEligibleOutflowsOf, mirrorPairDaysAllowed, type MirrorPairLeg } from "./movementMirrorPairs.js";
import { promoteSingleLegToTransfer } from "./movementWrites.js";

/** A deposit mail looking for its checking line. */
export type DepositMailQuery = {
  broker: BrokerSlug;
  message_id: string;
  /** The mail's Chile day: when the broker says the pesos arrived. */
  occurred_on: string;
  amount: number;
  /** The accounts the pesos may have left: a line of any of them fits, and two that fit are ambiguous. */
  checking_account_ids: readonly number[];
  /** The last day a line dated after the mail may be this deposit. */
  window_end: string;
  /** Where the pesos arrived: two deposits into one account are interchangeable, two into different ones are not. */
  arrived_in: string | number;
};

export type DepositCheckingLineVerdict =
  /** The mail already stands for this movement (`broker_deposit_mail_claims`). */
  | { duplicate_of: number }
  /** This checking line is the deposit: it becomes the transfer, dated `occurred_on`. */
  | { promote_movement_id: number; occurred_on: string; checking_account_id: number }
  /** These lines fit and the batch cannot say which is the mail's. */
  | { ambiguous: number[] };

/** What an ambiguous deposit's row says to the person who settles it. */
export function depositLinesAmbiguousReason(movementIds: readonly number[]): string {
  return `checking lists ${movementIds.length} lines this deposit may be (movements ${movementIds.join(", ")}) — enter the deposit by hand on the broker's peso account, then pair it with the right line in /panel/mirror-pairs`;
}

/** The movement a deposit mail was matched to, or null. */
export function claimedMovementId(messageId: string): number | null {
  const row = db.prepare(`SELECT movement_id FROM broker_deposit_mail_claims WHERE message_id = ?`).get(messageId) as { movement_id: number } | undefined;
  return row?.movement_id ?? null;
}

function lineFits(line: MirrorPairLeg, q: DepositMailQuery, coins: number): boolean {
  if (line.currency !== HOME_CURRENCY || Math.round(line.amount * coins) !== -Math.round(q.amount * coins)) return false;
  return mirrorPairDaysAllowed(line.occurred_on, q.occurred_on) || (line.occurred_on > q.occurred_on && line.occurred_on <= q.window_end);
}

/**
 * For each deposit of a batch (null: not a deposit looking for a line), what checking already
 * holds of it: its remembered movement, the one line that is it, the lines it cannot choose
 * between, or null when checking lists nothing for it.
 */
export function matchDepositCheckingLines(queries: readonly (DepositMailQuery | null)[]): (DepositCheckingLineVerdict | null)[] {
  const coins = 10 ** currencyMinorDigits(HOME_CURRENCY);
  const eligibleByAccount = new Map<number, MirrorPairLeg[]>();
  const eligible = (accountId: number): MirrorPairLeg[] => {
    let legs = eligibleByAccount.get(accountId);
    if (legs == null) eligibleByAccount.set(accountId, (legs = mirrorEligibleOutflowsOf(accountId)));
    return legs;
  };
  const verdicts: (DepositCheckingLineVerdict | null)[] = queries.map(() => null);
  const candidates = queries.map((q, index) => {
    if (q == null) return null;
    const claimed = claimedMovementId(q.message_id);
    if (claimed != null) {
      verdicts[index] = { duplicate_of: claimed };
      return null;
    }
    return q.checking_account_ids.flatMap((account_id) =>
      eligible(account_id)
        .filter((line) => lineFits(line, q, coins))
        .map((line) => ({ line, printed: brokerPrintedOn(line.id) }))
        .filter(({ printed }) => lineMayBeOf(printed, q.broker))
        .map(({ line, printed }) => ({ named: printed != null, id: line.id, distance: Math.abs(daysBetweenIso(q.occurred_on, line.occurred_on)), day: line.occurred_on, account_id }))
    );
  });
  const lines = brokerLineVerdicts(candidates, (i) => queries[i]?.arrived_in ?? "");
  for (const [i, verdict] of lines.entries()) {
    const q = queries[i];
    if (q == null || verdict == null) continue;
    if ("ambiguous" in verdict) {
      verdicts[i] = verdict;
      continue;
    }
    const mine = candidates[i]?.find((c) => c.id === verdict.line);
    if (mine == null) throw new Error(`deposit mail ${q.message_id}: matched to line ${verdict.line}, which was not offered`);
    verdicts[i] = { promote_movement_id: mine.id, occurred_on: transferDayOfLine(mine.day, q.occurred_on), checking_account_id: mine.account_id };
  }
  return verdicts;
}

/**
 * Turn the checking line into the checking → broker transfer, in place, and remember which mail
 * it stands for. The line keeps its note (the bank's text); the day the bank filed it stays as the
 * transfer's posting on checking, which the cartola checks read.
 */
export function promoteCheckingLineToDeposit(p: {
  broker: BrokerSlug;
  message_id: string;
  movement_id: number;
  checking_account_id: number;
  /** Where the pesos arrived: the broker's peso balance, or the goal a deposit went straight to. */
  broker_account_id: number;
  occurred_on: string;
  /** The mail's day and the last day its line may have (`DepositMailQuery`). */
  mail_day: string;
  window_end: string;
  /** The cuotas the deposit bought, when it went straight to a goal. */
  units_delta?: string | null;
}): void {
  const before = db.prepare(`SELECT note FROM movements WHERE id = ?`).get(p.movement_id) as { note: string | null } | undefined;
  if (before == null) throw new Error(`deposit mail ${p.message_id}: checking line ${p.movement_id} is gone`);
  const bankDay = bankPostedOn(p.movement_id, p.checking_account_id);
  recordPromotedLine(p.movement_id, { account_id: p.checking_account_id, broker: p.broker, mail_day: p.mail_day, ...depositLineDays(p.mail_day, p.window_end) });
  const promoted = promoteSingleLegToTransfer(p.movement_id, {
    fromAccountId: p.checking_account_id,
    toAccountId: p.broker_account_id,
    note: before.note,
    unitsDelta: p.units_delta ?? null,
    occurredOn: p.occurred_on,
  });
  if (!promoted) throw new Error(`deposit mail ${p.message_id}: movement ${p.movement_id} was not an unpaired single-leg row — not promoted`);
  recordBankPosting(p.movement_id, p.checking_account_id, bankDay);
  recordDepositMailClaim({ broker: p.broker, message_id: p.message_id, movement_id: p.movement_id, unlisted: null });
}
