/**
 * The deposits on a goal alone that a bank line on file may have paid, when nothing says which is whose: several lines
 * fit, or another deposit fits the same one. They are a person's to settle, on /flows/deposits/reconciliation; the money
 * is on its goal either way, and until then the line counts as money that left. The next send of the mails settles by
 * itself one that a later document or mail decided.
 *
 * The answer is the pair the mirrors panel would convert (`convertAnsweredPair`), which offers only a line of the
 * deposit's day or before it: the bank may date it later. It is undone there, among the confirmed pairs.
 */
import { resolveAppMessages } from "./appMessages.js";
import { goalRowWaitsForLine } from "./brokerDepositCheckingLines.js";
import { goalRowsWithTheirLines, transferDayOfLine } from "./brokerMailTransfers.js";
import { db } from "./db.js";
import { InputError } from "./inputError.js";
import { convertAnsweredPair, MirrorPairConflictError } from "./movementMirrorConvert.js";
import type { MirrorPairLeg } from "./movementMirrorPairs.js";
import { movementWrite } from "./movementWrites.js";
import { depositTieKey } from "./retiroUnlistedCondition.js";

export type DepositLineTie = { movement_id: number; mail_day: string; lines: readonly MirrorPairLeg[] };

export function openDepositLineTies(): DepositLineTie[] {
  return goalRowsWithTheirLines().flatMap(({ t, lines }) =>
    lines.length > 0 && goalRowWaitsForLine(t.id) ? [{ movement_id: t.id, mail_day: t.mail_day, lines }] : []
  );
}

/** A person's answer: `lineId` is the money of the deposit. Only what the page offers now is accepted. */
export function confirmDepositLine(depositId: number, lineId: number): { transfer_movement_id: number } {
  return db.transaction(() =>
    movementWrite(() => {
      const tie = openDepositLineTies().find((t) => t.movement_id === depositId);
      const line = tie?.lines.find((l) => l.id === lineId);
      if (tie == null || line == null) throw new InputError(`deposit ${depositId} and bank line ${lineId} are not offered as one transfer`, 409);
      const transfer_movement_id = converted(lineId, depositId, transferDayOfLine(line.occurred_on, tie.mail_day));
      resolveAppMessages(depositTieKey(depositId));
      return { transfer_movement_id };
    })
  )();
}

function converted(lineId: number, depositId: number, day: string): number {
  try {
    return convertAnsweredPair({ out_movement_id: lineId, in_movement_id: depositId }, day);
  } catch (e) {
    if (e instanceof MirrorPairConflictError) throw new InputError(e.message, 409);
    throw e;
  }
}
