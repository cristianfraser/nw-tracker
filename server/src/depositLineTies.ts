/**
 * The deposits that a bank line on file may have paid, when nothing says which is whose: several lines fit, or another
 * deposit fits the same one. They are a person's to settle, on /flows/deposits/reconciliation; the money is on its account
 * either way, and until then the line counts as money that left. Two sources:
 *
 *  - a deposit on a goal alone that its broker's mail put there ({@link openDepositLineTies}). The next send of the mails
 *    settles by itself one that a later document or mail decided;
 *  - any other deposit the matcher leaves open (`depositDebitPairs.ts`), decided again on each read.
 *
 * A recent one of either is said in «Needs attention» ({@link settleDepositTieConditions}); an older one is only listed.
 *
 * The answer is the pair the mirrors panel would convert (`convertAnsweredPair`), which offers only a line of the
 * deposit's day or before it: the bank may date it later. It is undone there, among the confirmed pairs. A deposit the
 * panel cannot make a transfer of (Buda's rows, a line after the deposit) is linked to its line by hand instead
 * (`handDepositLinks.ts`).
 */
import { addDaysIso, monthEndUtcYmd } from "nw-tracker-contracts";
import { accountKindSlugForAccountId } from "./accountBucket.js";
import { openAppMessageKeys, resolveAppMessages } from "./appMessages.js";
import { goalRowWaitsForLine } from "./brokerDepositCheckingLines.js";
import { transferDayOfLine } from "./bankLineDay.js";
import { depositsTheirMailDecides, goalRowsWithTheirLines } from "./brokerMailTransfers.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";
import { depositsWaitingForDebit, type DebitToExplain } from "./depositDebitPairs.js";
import { loadF22RefundMovements } from "./f22Settlements.js";
import { linkDebitByHand } from "./handDepositLinks.js";
import { InputError } from "./inputError.js";
import { convertAnsweredPair, MirrorPairConflictError } from "./movementMirrorConvert.js";
import { loadPairingContext, pairingWindow, type MirrorPairLeg } from "./movementMirrorPairs.js";
import { MATCH_WINDOWS } from "./matching/windows.js";
import { MONTH_PRECISION_ACCOUNT_KIND_SLUGS } from "./monthPrecisionAccountKinds.js";
import { movementWrite } from "./movementWrites.js";
import { DEPOSIT_TIE_KEY_PREFIX, depositTieKey, reportTiedDeposits } from "./retiroUnlistedCondition.js";

export type DepositLineTie = { movement_id: number; mail_day: string; lines: readonly MirrorPairLeg[] };

export function openDepositLineTies(): DepositLineTie[] {
  return goalRowsWithTheirLines().flatMap(({ t, lines }) =>
    lines.length > 0 && goalRowWaitsForLine(t.id) ? [{ movement_id: t.id, mail_day: t.mail_day, lines }] : []
  );
}

/** The deposits no mail put there that wait for a person. One a link or a tax refund explains by now waits for nobody. */
function depositsWaitingBesideMails(): (readonly [number, readonly DebitToExplain[]])[] {
  const mailDecides = depositsTheirMailDecides();
  const refunds = new Set(loadF22RefundMovements().map((r) => r.movement_id));
  const linked = db.prepare(`SELECT 1 FROM flow_links l JOIN movements m ON m.flow_id = l.counterpart_flow_id WHERE l.kind = 'funded_deposit' AND m.id = ?`);
  return [...depositsWaitingForDebit()].filter(([id]) => !mailDecides.has(id) && !refunds.has(id) && linked.get(id) == null);
}

/** The lines offered for each deposit, by movement. */
export function depositLinesOffered(): ReadonlyMap<number, readonly number[]> {
  const byMail = openDepositLineTies().map((t) => [t.movement_id, t.lines.map((l) => l.id)] as const);
  return new Map([...depositsWaitingBesideMails().map(([id, debits]) => [id, debits.map((d) => d.id)] as const), ...byMail]);
}

/** The last day a line of the deposit may be dated: until it has passed, one that decides may still be listed. */
function lastLineDay(day: string, accountId: number): string {
  const byMonth = MONTH_PRECISION_ACCOUNT_KIND_SLUGS.has(accountKindSlugForAccountId(accountId) ?? "");
  return byMonth ? monthEndUtcYmd(day.slice(0, 7)) : addDaysIso(day, MATCH_WINDOWS.deposit_outflow.daysAfter);
}

/** Raises the condition of each recent deposit that waits for a person, and ends those of the ones that no longer do. Returns the keys raised. */
export function settleDepositTieConditions(today = chileCalendarTodayYmd()): string[] {
  const dayOf = db.prepare(`SELECT occurred_on, account_id FROM movements WHERE id = ?`);
  const others = depositsWaitingBesideMails().map(([movement_id, lines]) => {
    const { occurred_on, account_id } = dayOf.get(movement_id) as { occurred_on: string; account_id: number };
    return { movement_id, day: occurred_on, may_change: lastLineDay(occurred_on, account_id) >= today, lines };
  });
  return reportTiedDeposits([...others, ...openDepositLineTies().map((t) => ({ movement_id: t.movement_id, day: t.mail_day, may_change: false, lines: t.lines }))], today);
}

/** Ends the conditions of deposits that no longer wait, after a write that may have settled one. Raises none: more documents may be coming. */
export function endSettledDepositTies(): void {
  const open = openAppMessageKeys(DEPOSIT_TIE_KEY_PREFIX);
  if (open.length === 0) return;
  const waiting = new Set([...depositLinesOffered().keys()].map(depositTieKey));
  for (const key of open) if (!waiting.has(key)) resolveAppMessages(key);
}

/** A person's answer: `lineId` is the money of the deposit. Only what the page offers now is accepted. */
export function confirmDepositLine(depositId: number, lineId: number): { transfer_movement_id: number | null } {
  return db.transaction(() =>
    movementWrite(() => {
      const tie = openDepositLineTies().find((t) => t.movement_id === depositId);
      if (depositLinesOffered().get(depositId)?.includes(lineId) !== true) {
        throw new InputError(`deposit ${depositId} and bank line ${lineId} are not offered as one transfer`, 409);
      }
      const line = tie?.lines.find((l) => l.id === lineId);
      const answer =
        tie == null || line == null ? answerOpenDeposit(depositId, lineId) : { transfer_movement_id: converted(lineId, depositId, transferDayOfLine(line.occurred_on, tie.mail_day)) };
      resolveAppMessages(depositTieKey(depositId));
      return answer;
    })
  )();
}

/** The answer for a deposit no mail put there: one transfer when the panel could make it, on the line's day, else a link by hand. */
function answerOpenDeposit(depositId: number, lineId: number): { transfer_movement_id: number | null } {
  const ctx = loadPairingContext();
  const [out, inn] = [ctx.outs.find((o) => o.id === lineId), ctx.ins.find((i) => i.id === depositId)];
  if (out != null && inn != null && pairingWindow(ctx, out, inn) != null) return { transfer_movement_id: converted(lineId, depositId, out.occurred_on) };
  linkDebitByHand(lineId, depositId);
  return { transfer_movement_id: null };
}

function converted(lineId: number, depositId: number, day: string): number {
  try {
    return convertAnsweredPair({ out_movement_id: lineId, in_movement_id: depositId }, day);
  } catch (e) {
    if (e instanceof MirrorPairConflictError) throw new InputError(e.message, 409);
    throw e;
  }
}
