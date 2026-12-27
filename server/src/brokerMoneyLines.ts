/**
 * Which bank lines are money a broker's mail may still be about. A line that is explained never is: one that prints
 * another person's RUT, a card's or credit line's payment, a charge of the bank, a term deposit's (the capital-markets
 * desk's charge, or the credit that names the deposit), one a person linked to a deposit.
 * The mail's search over the lines on file and a bank document's lines looking for a mail's transfer
 * (`transferLegAssignment.ts`) ask the same, or the ledger would depend on which came first: so what decides is what
 * the bank printed, never a pair the card's payment has or not yet.
 */
import type { Database } from "better-sqlite3";
import { bankRowText, isBankListedRow } from "./bankRowFacts.js";
import { fixedBankDescriptionPattern } from "./cards/bankDescriptionRules.js";
import { isCheckingBankChargeDescription } from "./checkingBankCharges.js";
import { isDapReturnCreditDescription, isMercadoCapitalesCargoDescription, stripCheckingBranchPrefix } from "./checkingDescriptionPredicates.js";
import { db } from "./db.js";
import { printsAnotherPerson } from "./mirrorCounterparts.js";

const CARD_PAYMENT = fixedBankDescriptionPattern("cc_payment");

/** Whether what a line prints explains it. Read once for many lines: it loads whose RUTs are the owner's. */
export function printExplains(): (description: string) => boolean {
  const anotherPerson = printsAnotherPerson();
  return (description) => {
    if (isCheckingBankChargeDescription(description)) return true;
    // The desk's money orders are left out with its deposits: which of the two a charge is, only a later document says.
    return [description.trim(), stripCheckingBranchPrefix(description).trim()].some(
      (text) => CARD_PAYMENT.test(text) || anotherPerson(text) || isMercadoCapitalesCargoDescription(text) || isDapReturnCreditDescription(text)
    );
  };
}

/** {@link printExplains} for movements on file, and the ones a person linked to a deposit. */
export function movementExplained(): (movementId: number) => boolean {
  const byPrint = printExplains();
  const linked = db.prepare(
    `SELECT 1 FROM flow_links l JOIN movements m ON m.flow_id = l.flow_id WHERE m.id = ? AND l.kind = 'funded_deposit' AND l.link_source = 'manual'`
  );
  return (id) => (isBankListedRow(id) && byPrint(bankRowText(id).description)) || linked.get(id) !== undefined;
}

/** The lines a person said are not the deposit on `movementId` (`movement_mirror_pair_rejections`). */
export function linesRefusedFor(movementId: number): ReadonlySet<number> {
  return new Set(db.prepare(`SELECT out_movement_id FROM movement_mirror_pair_rejections WHERE in_movement_id = ?`).pluck().all(movementId) as number[]);
}

/** Those refusals follow the deposit to the row that stands for it now, and back when that one is taken back. */
export function moveRefusedLines(fromMovementId: number, toMovementId: number, dbHandle: Database = db): void {
  dbHandle.prepare(`UPDATE OR IGNORE movement_mirror_pair_rejections SET in_movement_id = ? WHERE in_movement_id = ?`).run(toMovementId, fromMovementId);
}
