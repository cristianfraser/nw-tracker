/**
 * The deposits that a bank line on file may have paid, when nothing says which is whose: several lines fit, or another
 * deposit fits the same one. They are a person's to settle, on /flows/deposits/reconciliation; the money is on its account
 * either way, and until then the line counts as money that left. Two sources:
 *
 *  - a deposit on a goal alone that its broker's mail put there ({@link openDepositLineTies}). The next send of the mails
 *    settles by itself one that a later document or mail decided;
 *  - any other deposit the matcher leaves open (`depositDebitPairs.ts`), decided again on each read.
 *
 * The answer is the pair the mirrors panel would convert (`convertAnsweredPair`), which offers only a line of the
 * deposit's day or before it: the bank may date it later. It is undone there, among the confirmed pairs. A deposit the
 * panel cannot make a transfer of (Buda's rows, a line after the deposit) is linked to its line by hand instead
 * (`handDepositLinks.ts`).
 */
import { resolveAppMessages } from "./appMessages.js";
import { goalRowWaitsForLine } from "./brokerDepositCheckingLines.js";
import { depositsTheirMailDecides, goalRowsWithTheirLines, transferDayOfLine } from "./brokerMailTransfers.js";
import { db } from "./db.js";
import { depositsWaitingForDebit } from "./depositDebitPairs.js";
import { linkDebitByHand } from "./handDepositLinks.js";
import { InputError } from "./inputError.js";
import { convertAnsweredPair, MirrorPairConflictError } from "./movementMirrorConvert.js";
import { loadPairingContext, pairingWindow, type MirrorPairLeg } from "./movementMirrorPairs.js";
import { movementWrite } from "./movementWrites.js";
import { depositTieKey } from "./retiroUnlistedCondition.js";

export type DepositLineTie = { movement_id: number; mail_day: string; lines: readonly MirrorPairLeg[] };

export function openDepositLineTies(): DepositLineTie[] {
  return goalRowsWithTheirLines().flatMap(({ t, lines }) =>
    lines.length > 0 && goalRowWaitsForLine(t.id) ? [{ movement_id: t.id, mail_day: t.mail_day, lines }] : []
  );
}

/** The lines offered for each deposit, by movement. */
export function depositLinesOffered(): ReadonlyMap<number, readonly number[]> {
  const byMail = openDepositLineTies().map((t) => [t.movement_id, t.lines.map((l) => l.id)] as const);
  const mailDecides = depositsTheirMailDecides();
  const others = [...depositsWaitingForDebit()].filter(([id]) => !mailDecides.has(id)).map(([id, debits]) => [id, debits.map((d) => d.id)] as const);
  return new Map([...others, ...byMail]);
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
      if (tie == null || line == null) return answerOpenDeposit(depositId, lineId);
      const transfer_movement_id = converted(lineId, depositId, transferDayOfLine(line.occurred_on, tie.mail_day));
      resolveAppMessages(depositTieKey(depositId));
      return { transfer_movement_id };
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
