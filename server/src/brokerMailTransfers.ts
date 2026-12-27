/**
 * The transfers written from a broker's mail that no bank document lists yet: a deposit
 * (`broker_deposit_mail_claims`, while its `unlisted_*` days are set) and a retiro
 * (`fintual_synthetic_retiro_transfers`, unconfirmed). They are the app's reading of the mail, not yet
 * the bank's (`bankListedMovements.ts`).
 *
 * The bank document that brings the lines decides each with the verdict the mail would have met had the
 * lines come first (`transferLegAssignment.ts`): one line is it, and the transfer takes the day the mail
 * would have given it; several may be it, and the transfer is withdrawn. The mail, sent again on the
 * next run, then finds those lines and is a person's, as when the bank came first.
 *
 * A deposit that went straight to a goal is on the goal alone until its line is found. One line makes that
 * row the transfer, in place; several leave it there, waiting, and it is judged again with every document
 * and every send of its mail.
 *
 * The line a mail's transfer was matched to, by either side, is kept as printed (`broker_transfer_lines`)
 * and judged again when a later document lists another that fits, until the documents answer for all its
 * days: a transfer that would no longer be that line gives it back ({@link releaseTransferLine}). A mail that
 * arrives later asks the same of the lines earlier mails took (`brokerDepositCheckingLines.ts`).
 */
import type { Database } from "better-sqlite3";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { bankDocumentsCover } from "./bankDataCoverage.js";
import { bankRowText, isBankListedRow } from "./bankRowFacts.js";
import { brokerPrintedIn, brokerPrintedOn, lineMayBeOf } from "./brokerBankLines.js";
import { linesRefusedFor, moveRefusedLines, movementExplained } from "./brokerMoneyLines.js";
import type { BrokerSlug } from "./brokerSlug.js";
import { settleCashOpeningsOfBroker } from "./cashOpeningBalances.js";
import { chileCalendarAddDays } from "./chileDate.js";
import { bankDateMatchesTransferDate } from "./checkingTransferLegReconcile.js";
import { db } from "./db.js";
import { flowHoldsAssignments } from "./flows/mirrorLegFlows.js";
import { MATCH_WINDOWS } from "./matching/windows.js";
import { CHECKING_INTERNAL_TRANSFER_CC_EXPENSE_SLUG, DEPOSITS_CC_EXPENSE_SLUG } from "./ccExpenseCategories.js";
import { checkingMovementFlowKind } from "./checkingBankCharges.js";
import { HOME_CURRENCY, currencyMinorDigits } from "./displayUnits.js";
import { listMovementBalanceCashAccountIds } from "./movementBalanceCashAccounts.js";
import { bankPostedOn, recordBankPosting } from "./movementBankPostings.js";
import { fintualGoalAccountIds } from "./fintualNamedGoals.js";
import { dailyListingFacts, recordBankListingFacts } from "./movementListingFacts.js";
import { mirrorEligibleOutflowsOf, type MirrorPairLeg } from "./movementMirrorPairs.js";
import { deleteMovements, demoteTransferToSingleLeg, insertBankPesoMovement, insertMovement, promoteSingleLegToTransfer, restateMovementDay } from "./movementWrites.js";
import { partialMovementNote, type PartialBankMovement } from "./partialBankMovement.js";
import type { MailTransferVerdicts, MatchedMailTransfer, OpenMailTransfer } from "./transferLegAssignment.js";

/** Remembers which mail a deposit's transfer stands for, and the days its debit may be dated while the bank has not listed it. */
export function recordDepositMailClaim(p: {
  broker: BrokerSlug;
  message_id: string;
  movement_id: number;
  unlisted: { mail_day: string; window_end: string } | null;
}): void {
  db.prepare(
    `INSERT INTO broker_deposit_mail_claims (message_id, broker, movement_id, unlisted_mail_day, unlisted_window_end) VALUES (?, ?, ?, ?, ?)`
  ).run(p.message_id, p.broker, p.movement_id, p.unlisted?.mail_day ?? null, p.unlisted?.window_end ?? null);
}

/** A deposit with no line looks from the day the mails on file give it now: one on its goal alone always waits, also after a pair of it was undone. */
export function restateUnlistedDeposit(d: { message_id: string; occurred_on: string; window_end: string }): void {
  db.prepare(
    `UPDATE broker_deposit_mail_claims SET unlisted_mail_day = ?, unlisted_window_end = ?
     WHERE message_id = ? AND (unlisted_mail_day IS NOT ? OR unlisted_window_end IS NOT ?)
       AND (unlisted_mail_day IS NOT NULL OR EXISTS (SELECT 1 FROM movements m WHERE m.id = movement_id AND m.account_id IS NOT NULL))`
  ).run(d.occurred_on, d.window_end, d.message_id, d.occurred_on, d.window_end);
}

/**
 * The day a transfer takes when its line and its mail state two: the mail's when the bank dated the line
 * after it and that date is the wire's posting (`bankDateMatchesTransferDate`), else the line's own.
 */
export function transferDayOfLine(lineDay: string, mailDay: string): string {
  return mailDay < lineDay && bankDateMatchesTransferDate(lineDay, mailDay) ? mailDay : lineDay;
}

/** The days a deposit's debit may be dated, from its mail's day to the adapter's `debitWindowEnd`. */
export const depositLineDays = (mailDay: string, windowEnd: string) => ({ first_day: chileCalendarAddDays(mailDay, -MATCH_WINDOWS.mirror_pair.daysAfter), last_day: windowEnd });
/** The days a retiro's credit may be dated: a wire never posts before it is paid. */
export const retiroLineDays = (paidOn: string) => ({ first_day: paidOn, last_day: chileCalendarAddDays(paidOn, MATCH_WINDOWS.broker_settlement.daysAfter) });

type TransferLine = { account_id: number; broker: BrokerSlug; mail_day: string; first_day: string; last_day: string; bank_day: string; stored_day: string; description: string; document_no: string };

function recordTransferLine(movementId: number, l: TransferLine, dbHandle: Database): void {
  dbHandle
    .prepare(
      `INSERT INTO broker_transfer_lines (movement_id, account_id, broker, mail_day, first_day, last_day, bank_day, stored_day, description, document_no)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(movementId, l.account_id, l.broker, l.mail_day, l.first_day, l.last_day, l.bank_day, l.stored_day, l.description, l.document_no);
}

/** Keeps the bank row a mail is about to turn into its transfer. Call it before the row is promoted. */
export function recordPromotedLine(movementId: number, p: Pick<TransferLine, "account_id" | "broker" | "mail_day" | "first_day" | "last_day">): void {
  const { occurred_on } = db.prepare(`SELECT occurred_on FROM movements WHERE id = ?`).get(movementId) as { occurred_on: string };
  const text = bankRowText(movementId);
  recordTransferLine(movementId, { ...p, bank_day: bankPostedOn(movementId, p.account_id), stored_day: occurred_on, description: text.description, document_no: text.document_no ?? "" }, db);
}

/** The mails' transfers of `accountId` that have their line. */
export function recordedTransferLines(accountId: number, dbHandle: Database = db): (MatchedMailTransfer & { description: string })[] {
  const rows = dbHandle
    .prepare(
      `SELECT m.id, l.broker, COALESCE(c.message_id, t.message_id, '') AS message_id, l.mail_day, l.first_day, l.last_day, l.bank_day, l.stored_day, l.description,
              CASE WHEN m.to_account_id = l.account_id THEN m.amount_minor ELSE -m.amount_minor END AS signed_coins,
              CASE WHEN m.to_account_id = l.account_id THEN m.from_account_id ELSE m.to_account_id END AS other_account_id
       FROM broker_transfer_lines l JOIN movements m ON m.id = l.movement_id
       LEFT JOIN broker_deposit_mail_claims c ON c.movement_id = m.id LEFT JOIN movement_event_times t ON t.movement_id = m.id
       WHERE l.account_id = ? ORDER BY l.mail_day, m.id`
    )
    .all(accountId) as (OpenMailTransfer & { bank_day: string; stored_day: string; description: string })[];
  return rows.map(({ bank_day, stored_day, description, ...t }) => ({ ...t, description, line: { bank_day, stored_day, printed: brokerPrintedIn(description) } }));
}

/**
 * {@link recordedTransferLines}, while the bank's documents on file do not answer for every day another line
 * may have (through the day after the last, as a listing's own day can still change). One a person filed
 * something on stays as it is.
 */
export function matchedMailTransfers(accountId: number, dbHandle: Database = db): MatchedMailTransfer[] {
  return recordedTransferLines(accountId, dbHandle).filter((t) => !bankDocumentsCover(accountId, t.first_day, addDaysIso(t.last_day, 1), dbHandle) && !heldByAPerson(t.id, dbHandle));
}

/** The line as its bank printed it. */
const lineOf = (l: TransferLine, t: { to_account_id: number; amount_minor: number }): PartialBankMovement => ({
  occurred_on: l.bank_day,
  description: l.description,
  document_no: l.document_no,
  amount_clp: (t.to_account_id === l.account_id ? t.amount_minor : -t.amount_minor) / 10 ** currencyMinorDigits(HOME_CURRENCY),
});

/** Gives the line of a transfer that is no longer its own row back. */
function restoreLine(l: TransferLine, line: PartialBankMovement, dbHandle: Database): number {
  const id = insertBankPesoMovement(
    { accountId: l.account_id, amount: line.amount_clp, occurredOn: l.stored_day, note: partialMovementNote(line), flowKind: checkingMovementFlowKind(line.description, line.amount_clp), listed: dailyListingFacts(line) },
    dbHandle
  );
  if (l.stored_day !== l.bank_day) recordBankPosting(id, l.account_id, l.bank_day, dbHandle, "fetch");
  return id;
}

/** The parts a deposit's mail put on its goals from the peso balance the deposit went to. */
function splitPartsOf(messageId: string, balanceAccountId: number, amountMinor: number, dbHandle: Database): { id: number; to_account_id: number; units_delta: number | null; occurred_on: string }[] {
  const parts = dbHandle
    .prepare(
      `SELECT m.id, m.to_account_id, m.units_delta, m.occurred_on, m.amount_minor FROM movement_event_times t JOIN movements m ON m.id = t.movement_id
       WHERE t.message_id = ? AND m.from_account_id = ? AND m.currency = '${HOME_CURRENCY}'`
    )
    .all(messageId, balanceAccountId) as { id: number; to_account_id: number; units_delta: number | null; occurred_on: string; amount_minor: number }[];
  return parts.reduce((sum, p) => sum + p.amount_minor, 0) === amountMinor && parts.every((p) => !heldByAPerson(p.id, dbHandle)) ? parts : [];
}

/**
 * Undoes the match of a mail's transfer to its line: the line is a plain row again (`restore`; not when the
 * document being read is about to write it), and what the mail alone states stays, a deposit's pesos and
 * cuotas on its goals. A deposit into the peso balance and a retiro are gone until their mail is planned again.
 */
export function releaseTransferLine(movementId: number, restore: boolean, dbHandle: Database = db): void {
  const kept = dbHandle.prepare(`SELECT * FROM broker_transfer_lines WHERE movement_id = ?`).get(movementId) as TransferLine | undefined;
  if (kept == null) throw new Error(`transfer ${movementId}: no bank line on file to give back`);
  const t = dbHandle.prepare(`SELECT from_account_id, to_account_id, amount_minor, units_delta, note FROM movements WHERE id = ?`).get(movementId) as {
    note: string | null;
    from_account_id: number;
    to_account_id: number;
    amount_minor: number;
    units_delta: number | null;
  };
  const claim = dbHandle.prepare(`SELECT message_id FROM broker_deposit_mail_claims WHERE movement_id = ?`).get(movementId) as { message_id: string } | undefined;
  const toGoal = claim != null && fintualGoalAccountIds().includes(t.to_account_id);
  const parts = claim == null || toGoal ? [] : splitPartsOf(claim.message_id, t.to_account_id, t.amount_minor, dbHandle);
  // The row is the bank's own when the mail found the line first, else the mail's.
  const isTheLine = isBankListedRow(movementId);
  dbHandle.prepare(`DELETE FROM broker_transfer_lines WHERE movement_id = ?`).run(movementId);
  dbHandle.prepare(`DELETE FROM broker_deposit_mail_claims WHERE movement_id = ?`).run(movementId);

  if (!isTheLine) {
    // The bank's mail of the transfer is the line's: on the goal's row it would keep it from looking for its line.
    const line = restore ? restoreLine(kept, lineOf(kept, t), dbHandle) : null;
    if (line != null) dbHandle.prepare(`UPDATE movement_transfer_notices SET movement_id = ? WHERE movement_id = ? AND account_id = ?`).run(line, movementId, kept.account_id);
    // With no line yet, the settle after the document pairs it again.
    dbHandle.prepare(`DELETE FROM movement_transfer_notices WHERE movement_id = ? AND account_id = ?`).run(movementId, kept.account_id);
  }
  let goalRow: number | null = null;
  if (toGoal && !isTheLine) {
    // The line's, which the next reading of the expenses files again.
    dbHandle.prepare(`DELETE FROM flow_categories WHERE flow_id = (SELECT flow_id FROM movements WHERE id = ?) AND ${FILED_BY_READING_SQL}`).run(movementId);
    dbHandle.prepare(`DELETE FROM movement_bank_postings WHERE movement_id = ?`).run(movementId);
    demoteTransferToSingleLeg(movementId, { accountId: t.to_account_id, unitsDelta: t.units_delta, occurredOn: kept.last_day }, dbHandle);
    goalRow = movementId;
  } else if (toGoal) {
    // An investment's window ends on its own day.
    goalRow = insertMovement(
      { accountId: t.to_account_id, amount: t.amount_minor / 10 ** currencyMinorDigits(HOME_CURRENCY), currency: HOME_CURRENCY, occurredOn: kept.last_day, note: `Fintual · deposit mail of ${kept.mail_day}`, unitsDelta: t.units_delta },
      dbHandle
    );
    moveRefusedLines(movementId, goalRow, dbHandle);
  }
  if (goalRow !== movementId) {
    // Before a deletion too: what is filed on the line keeps its flow for the row the document writes.
    if (isTheLine) {
      dbHandle.prepare(`DELETE FROM movement_event_times WHERE movement_id = ?`).run(movementId);
      demoteTransferToSingleLeg(movementId, { accountId: kept.account_id, unitsDelta: null, occurredOn: kept.stored_day }, dbHandle);
    }
    if (restore && isTheLine) {
      recordBankPosting(movementId, kept.account_id, kept.bank_day, dbHandle, "fetch");
      // Its evidence lost what the listing printed when it became a transfer: the place in a cartola was not kept.
      const period = /^import:cartola\|(\d{4}-\d{2})\|/.exec(t.note ?? "")?.[1] ?? null;
      recordBankListingFacts(movementId, { ...dailyListingFacts(lineOf(kept, t)), period_month: period }, dbHandle, { restoring: true });
    } else deleteMovements([movementId], dbHandle);
  }
  for (const p of parts) demoteTransferToSingleLeg(p.id, { accountId: p.to_account_id, unitsDelta: p.units_delta, occurredOn: p.occurred_on }, dbHandle);
  if (goalRow != null && claim != null) {
    recordDepositMailClaim({ broker: kept.broker, message_id: claim.message_id, movement_id: goalRow, unlisted: { mail_day: kept.mail_day, window_end: kept.last_day } });
  }
}

type GoalClaimRow = Pick<OpenMailTransfer, "id" | "broker" | "message_id" | "mail_day" | "last_day" | "other_account_id"> & { amount_minor: number };

/**
 * The deposits on a goal alone that wait for their line, and the plain lines of any checking account that fit
 * each. One a person filed something on waits for no line, on either side.
 */
export function goalRowsWithTheirLines(dbHandle: Database = db): { t: OpenMailTransfer; lines: MirrorPairLeg[] }[] {
  const waiting = dbHandle
    .prepare(
      `SELECT m.id, c.broker, c.message_id, c.unlisted_mail_day AS mail_day, c.unlisted_window_end AS last_day, m.amount_minor, m.account_id AS other_account_id
       FROM broker_deposit_mail_claims c JOIN movements m ON m.id = c.movement_id
       WHERE c.unlisted_mail_day IS NOT NULL AND m.account_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM flow_links k WHERE k.kind = 'funded_deposit' AND k.counterpart_flow_id = m.flow_id)
       ORDER BY c.unlisted_mail_day, m.id`
    )
    .all() as GoalClaimRow[];
  const rows = waiting.filter((r) => !heldByAPerson(r.id, dbHandle));
  if (rows.length === 0) return [];
  const plain = listMovementBalanceCashAccountIds().flatMap((id) => mirrorEligibleOutflowsOf(id));
  const coins = 10 ** currencyMinorDigits(HOME_CURRENCY);
  const explained = movementExplained();
  return rows.map(({ amount_minor, ...r }) => {
    const t: OpenMailTransfer = { ...r, ...depositLineDays(r.mail_day, r.last_day), signed_coins: -amount_minor, goal_alone: true };
    const refused = linesRefusedFor(r.id);
    const lines = plain.filter(
      (l) =>
        l.currency === HOME_CURRENCY && Math.round(l.amount * coins) === t.signed_coins && l.occurred_on >= t.first_day && l.occurred_on <= t.last_day &&
        !refused.has(l.id) && lineMayBeOf(brokerPrintedOn(l.id), t.broker) && !explained(l.id)
    );
    return { t, lines };
  });
}

/**
 * The broker deposits a plain line on file fits: the next send of their mail makes the one line the transfer, or
 * leaves several to a person. A link of the expenses would end that search, on whichever line was read first.
 */
export function depositsTheirMailDecides(): Set<number> {
  return new Set(goalRowsWithTheirLines(db).flatMap(({ t, lines }) => (lines.length > 0 ? [t.id] : [])));
}

/**
 * The deposits on a goal alone whose line no document listed yet: their mail names no account, so the line
 * may be on any checking account. One already linked to a line keeps that link. One a plain line on file
 * already fits is not open to a document's lines, which are not all that may be it: the next send of its
 * mail judges them together (`brokerDepositCheckingLines.ts`).
 */
function openGoalRows(accountId: number, dbHandle: Database): OpenMailTransfer[] {
  if (!listMovementBalanceCashAccountIds().includes(accountId)) return [];
  return goalRowsWithTheirLines(dbHandle).flatMap(({ t, lines }) => (lines.length === 0 ? [t] : []));
}

/** The goal's row becomes the transfer from `accountId`, in place: its cuotas and its note stay. */
function promoteGoalRow(t: OpenMailTransfer, accountId: number, dbHandle: Database): void {
  const row = dbHandle.prepare(`SELECT note, units_delta FROM movements WHERE id = ?`).get(t.id) as { note: string | null; units_delta: number | null };
  const promoted = promoteSingleLegToTransfer(
    t.id,
    { fromAccountId: accountId, toAccountId: t.other_account_id, note: row.note, unitsDelta: row.units_delta, occurredOn: null },
    dbHandle
  );
  if (!promoted) throw new Error(`goal deposit ${t.id} is no longer a single-leg row — not joined to its bank line`);
}

/** The open transfers of `accountId`, a peso account, as its bank's lines meet them. */
export function openMailTransfers(accountId: number, dbHandle: Database = db): OpenMailTransfer[] {
  const deposits = dbHandle
    .prepare(
      `SELECT m.id, c.broker, c.message_id, c.unlisted_mail_day AS mail_day, c.unlisted_window_end AS last_day, m.amount_minor, m.to_account_id AS other_account_id
       FROM broker_deposit_mail_claims c JOIN movements m ON m.id = c.movement_id
       WHERE c.unlisted_mail_day IS NOT NULL AND m.from_account_id = ?
       ORDER BY c.unlisted_mail_day, m.id`
    )
    .all(accountId) as (Pick<OpenMailTransfer, "id" | "broker" | "message_id" | "mail_day" | "last_day" | "other_account_id"> & { amount_minor: number })[];
  const retiros = dbHandle
    .prepare(
      `SELECT m.id, s.message_id, s.paid_on AS mail_day, m.amount_minor, m.from_account_id AS other_account_id
       FROM fintual_synthetic_retiro_transfers s JOIN movements m ON m.id = s.movement_id
       WHERE s.confirmed_on IS NULL AND m.to_account_id = ?
       ORDER BY s.paid_on, m.id`
    )
    .all(accountId) as (Pick<OpenMailTransfer, "id" | "message_id" | "mail_day" | "other_account_id"> & { amount_minor: number })[];
  return [
    ...openGoalRows(accountId, dbHandle),
    ...deposits.map(({ amount_minor, ...d }) => ({ ...d, ...depositLineDays(d.mail_day, d.last_day), signed_coins: -amount_minor })),
    ...retiros.map(({ amount_minor, ...r }) => ({ ...r, broker: "fintual" as const, ...retiroLineDays(r.mail_day), signed_coins: amount_minor })),
  ];
}

/**
 * The categories that reading the expenses files on a plain bank line by itself (`registerUniquePurchaseMode`):
 * none, on a transfer that prints no name, or the one that says the pesos stayed the owner's. The same one filed
 * by a person (`set_by`) is theirs.
 */
const FILED_BY_READING_SQL = `(set_by = 'automatic' AND (category_id IS NULL OR category_id IN (SELECT id FROM cc_expense_categories WHERE slug IN ('${CHECKING_INTERNAL_TRANSFER_CC_EXPENSE_SLUG}', '${DEPOSITS_CC_EXPENSE_SLUG}'))))`;

/** What a person filed on the transfer would go with it, or a tax settlement names it. */
export function heldByAPerson(movementId: number, dbHandle: Database): boolean {
  const { flow_id } = dbHandle.prepare(`SELECT flow_id FROM movements WHERE id = ?`).get(movementId) as { flow_id: number | null };
  if (flow_id != null && flowHoldsAssignments(flow_id, dbHandle, FILED_BY_READING_SQL)) return true;
  return ["f22_settlements", "us_f1040_settlements"].some((t) => dbHandle.prepare(`SELECT 1 FROM ${t} WHERE movement_id = ?`).get(movementId) !== undefined);
}

/**
 * Writes what the assignment decided of the mails' transfers. Call it before the lines are claimed or
 * written. One a person filed something on is not withdrawn: it stays unlisted, which its overdue
 * condition reports (`retiroUnlistedCondition.ts`).
 */
export function applyMailTransferVerdicts(accountId: number, assigned: MailTransferVerdicts, dbHandle: Database = db): void {
  const restate = dbHandle.prepare(`UPDATE broker_transfer_lines SET bank_day = ?, stored_day = ?, description = ?, document_no = ? WHERE movement_id = ? AND account_id = ?`);
  for (const [id, l] of assigned.relisted) restate.run(l.bank_day, l.stored_day, l.description, l.document_no, id, accountId);
  if (assigned.listed_mail_transfers.size === 0 && assigned.withdrawn.length === 0) return;
  const settledBrokers = new Set<BrokerSlug>();
  const closeClaim = dbHandle.prepare(`UPDATE broker_deposit_mail_claims SET unlisted_mail_day = NULL, unlisted_window_end = NULL WHERE movement_id = ?`);
  const settled = openMailTransfers(accountId, dbHandle).filter(
    (t) => assigned.listed_mail_transfers.has(t.id) || (assigned.withdrawn.includes(t.id) && (t.goal_alone || !heldByAPerson(t.id, dbHandle)))
  );
  for (const t of matchedMailTransfers(accountId, dbHandle)) {
    if (!assigned.withdrawn.includes(t.id)) continue;
    releaseTransferLine(t.id, assigned.restored.includes(t.id), dbHandle);
    console.log(`${t.broker} transfer ${t.id}, matched to a bank line of ${t.line.bank_day}, withdrawn: another line that fits its mail of ${t.mail_day} was listed, so the mail decides again`);
    settledBrokers.add(t.broker);
  }
  for (const t of settled) {
    const line = assigned.listed_mail_transfers.get(t.id);
    // On its goal it stays, waiting: a line or a mail that comes later may settle it.
    if (line == null && t.goal_alone) continue;
    if (line == null) {
      deleteMovements([t.id], dbHandle);
      console.log(`${t.broker} transfer ${t.id}, written from its mail of ${t.mail_day}, withdrawn: several bank lines or transfers fit, so the mail is for a person`);
      continue;
    }
    if (t.goal_alone) promoteGoalRow(t, accountId, dbHandle);
    restateMovementDay(t.id, transferDayOfLine(line.stored_day, t.mail_day), dbHandle);
    recordTransferLine(
      t.id,
      { account_id: accountId, broker: t.broker, mail_day: t.mail_day, first_day: t.first_day, last_day: t.last_day, bank_day: line.bank_day, stored_day: line.stored_day, description: line.description, document_no: line.document_no },
      dbHandle
    );
    // A retiro's record is confirmed where its leg is claimed (`confirmSyntheticRetiroForTransferLeg`).
    closeClaim.run(t.id);
  }
  for (const { broker } of settled) settledBrokers.add(broker);
  for (const broker of settledBrokers) settleCashOpeningsOfBroker(broker);
}

export type UnlistedDeposit = { movement_id: number; broker: BrokerSlug; mail_day: string; window_end: string };

/** The transfers of a deposit (never a goal's own row, which claims no bank line) no bank document lists although the account's documents cover every day their debit may have. */
export function listOverdueUnlistedDeposits(today: string): UnlistedDeposit[] {
  const rows = db
    .prepare(
      `SELECT c.movement_id, c.broker, c.unlisted_mail_day AS mail_day, c.unlisted_window_end AS window_end, m.from_account_id
       FROM broker_deposit_mail_claims c JOIN movements m ON m.id = c.movement_id
       WHERE c.unlisted_mail_day IS NOT NULL AND m.from_account_id IS NOT NULL ORDER BY c.unlisted_mail_day, c.movement_id`
    )
    .all() as (UnlistedDeposit & { from_account_id: number })[];
  return rows.flatMap(({ from_account_id, ...d }) => (today > d.window_end && bankDocumentsCover(from_account_id, d.mail_day, d.window_end) ? [d] : []));
}
