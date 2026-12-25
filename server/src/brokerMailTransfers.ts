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
 * A deposit that went straight to a goal is on the goal alone until its line is listed. One line makes that
 * row the transfer, in place; several leave it on the goal, as the mail does when it finds them first.
 *
 * The line a mail's transfer was matched to, by either side, is kept as printed (`broker_transfer_lines`)
 * and judged again when a later document lists another that fits, until the documents answer for all its
 * days: a transfer that would no longer be that line is withdrawn and the line gets its row back.
 */
import type { Database } from "better-sqlite3";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { bankDocumentsCover } from "./bankDataCoverage.js";
import { bankRowText } from "./bankRowFacts.js";
import { brokerPrintedIn } from "./brokerBankLines.js";
import type { BrokerSlug } from "./brokerSlug.js";
import { settleCashOpeningsOfBroker } from "./cashOpeningBalances.js";
import { chileCalendarAddDays } from "./chileDate.js";
import { bankDateMatchesTransferDate } from "./checkingTransferLegReconcile.js";
import { db } from "./db.js";
import { flowHoldsAssignments } from "./flows/mirrorLegFlows.js";
import { MATCH_WINDOWS } from "./matching/windows.js";
import { checkingMovementFlowKind } from "./checkingBankCharges.js";
import { HOME_CURRENCY, currencyMinorDigits } from "./displayUnits.js";
import { listMovementBalanceCashAccountIds } from "./movementBalanceCashAccounts.js";
import { bankPostedOn, recordBankPosting } from "./movementBankPostings.js";
import { dailyListingFacts } from "./movementListingFacts.js";
import { deleteMovements, insertBankPesoMovement, promoteSingleLegToTransfer, restateMovementDay } from "./movementWrites.js";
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

/**
 * The mails' transfers of `accountId` that have their line, while the bank's documents on file do not answer
 * for every day another may have (through the day after the last, as a listing's own day can still change).
 * One a person filed something on stays as it is.
 */
export function matchedMailTransfers(accountId: number, dbHandle: Database = db): MatchedMailTransfer[] {
  const rows = dbHandle
    .prepare(
      `SELECT m.id, l.broker, l.mail_day, l.first_day, l.last_day, l.bank_day, l.stored_day, l.description,
              CASE WHEN m.to_account_id = l.account_id THEN m.amount_minor ELSE -m.amount_minor END AS signed_coins,
              CASE WHEN m.to_account_id = l.account_id THEN m.from_account_id ELSE m.to_account_id END AS other_account_id
       FROM broker_transfer_lines l JOIN movements m ON m.id = l.movement_id
       WHERE l.account_id = ? ORDER BY l.mail_day, m.id`
    )
    .all(accountId) as (OpenMailTransfer & { bank_day: string; stored_day: string; description: string })[];
  return rows
    .filter((r) => !bankDocumentsCover(accountId, r.first_day, addDaysIso(r.last_day, 1), dbHandle) && !heldByAPerson(r.id, dbHandle))
    .map(({ bank_day, stored_day, description, ...t }) => ({ ...t, line: { bank_day, stored_day, printed: brokerPrintedIn(description) } }));
}

/** Gives the line of a transfer about to be deleted its own row back. */
function restoreLine(l: TransferLine & { signed_minor: number }, dbHandle: Database): void {
  const line: PartialBankMovement = { occurred_on: l.bank_day, description: l.description, document_no: l.document_no, amount_clp: l.signed_minor / 10 ** currencyMinorDigits(HOME_CURRENCY) };
  const id = insertBankPesoMovement(
    { accountId: l.account_id, amount: line.amount_clp, occurredOn: l.stored_day, note: partialMovementNote(line), flowKind: checkingMovementFlowKind(line.description, line.amount_clp), listed: dailyListingFacts(line) },
    dbHandle
  );
  if (l.stored_day !== l.bank_day) recordBankPosting(id, l.account_id, l.bank_day, dbHandle, "fetch");
}

/**
 * The deposits on a goal alone whose line no document listed yet: their mail names no account, so the line
 * may be on any checking account. One already linked to a line keeps that link.
 */
function openGoalRows(accountId: number, dbHandle: Database): OpenMailTransfer[] {
  if (!listMovementBalanceCashAccountIds().includes(accountId)) return [];
  const rows = dbHandle
    .prepare(
      `SELECT m.id, c.broker, c.unlisted_mail_day AS mail_day, c.unlisted_window_end AS last_day, m.amount_minor, m.account_id AS other_account_id
       FROM broker_deposit_mail_claims c JOIN movements m ON m.id = c.movement_id
       WHERE c.unlisted_mail_day IS NOT NULL AND m.account_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM flow_links k WHERE k.kind = 'funded_deposit' AND k.counterpart_flow_id = m.flow_id)
       ORDER BY c.unlisted_mail_day, m.id`
    )
    .all() as (Pick<OpenMailTransfer, "id" | "broker" | "mail_day" | "last_day" | "other_account_id"> & { amount_minor: number })[];
  return rows.map(({ amount_minor, ...r }) => ({ ...r, ...depositLineDays(r.mail_day, r.last_day), signed_coins: -amount_minor, goal_alone: true }));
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
      `SELECT m.id, c.broker, c.unlisted_mail_day AS mail_day, c.unlisted_window_end AS last_day, m.amount_minor, m.to_account_id AS other_account_id
       FROM broker_deposit_mail_claims c JOIN movements m ON m.id = c.movement_id
       WHERE c.unlisted_mail_day IS NOT NULL AND m.from_account_id = ?
       ORDER BY c.unlisted_mail_day, m.id`
    )
    .all(accountId) as (Pick<OpenMailTransfer, "id" | "broker" | "mail_day" | "last_day" | "other_account_id"> & { amount_minor: number })[];
  const retiros = dbHandle
    .prepare(
      `SELECT m.id, s.paid_on AS mail_day, m.amount_minor, m.from_account_id AS other_account_id
       FROM fintual_synthetic_retiro_transfers s JOIN movements m ON m.id = s.movement_id
       WHERE s.confirmed_on IS NULL AND m.to_account_id = ?
       ORDER BY s.paid_on, m.id`
    )
    .all(accountId) as (Pick<OpenMailTransfer, "id" | "mail_day" | "other_account_id"> & { amount_minor: number })[];
  return [
    ...openGoalRows(accountId, dbHandle),
    ...deposits.map(({ amount_minor, ...d }) => ({ ...d, ...depositLineDays(d.mail_day, d.last_day), signed_coins: -amount_minor })),
    ...retiros.map(({ amount_minor, ...r }) => ({ ...r, broker: "fintual" as const, ...retiroLineDays(r.mail_day), signed_coins: amount_minor })),
  ];
}

/** What a person filed on the transfer would go with it, or a tax settlement names it. */
function heldByAPerson(movementId: number, dbHandle: Database): boolean {
  const { flow_id } = dbHandle.prepare(`SELECT flow_id FROM movements WHERE id = ?`).get(movementId) as { flow_id: number | null };
  if (flow_id != null && flowHoldsAssignments(flow_id, dbHandle)) return true;
  return ["f22_settlements", "us_f1040_settlements"].some((t) => dbHandle.prepare(`SELECT 1 FROM ${t} WHERE movement_id = ?`).get(movementId) !== undefined);
}

/**
 * Writes what the assignment decided of the mails' transfers. Call it before the lines are claimed or
 * written. One a person filed something on is not withdrawn: it stays unlisted, which its overdue
 * condition reports (`retiroUnlistedCondition.ts`).
 */
export function applyMailTransferVerdicts(accountId: number, assigned: MailTransferVerdicts, dbHandle: Database = db): void {
  if (assigned.listed_mail_transfers.size === 0 && assigned.withdrawn.length === 0) return;
  const settledBrokers = new Set<BrokerSlug>();
  const closeClaim = dbHandle.prepare(`UPDATE broker_deposit_mail_claims SET unlisted_mail_day = NULL, unlisted_window_end = NULL WHERE movement_id = ?`);
  const settled = openMailTransfers(accountId, dbHandle).filter(
    (t) => assigned.listed_mail_transfers.has(t.id) || (assigned.withdrawn.includes(t.id) && (t.goal_alone || !heldByAPerson(t.id, dbHandle)))
  );
  for (const t of matchedMailTransfers(accountId, dbHandle)) {
    if (!assigned.withdrawn.includes(t.id)) continue;
    const kept = dbHandle.prepare(`SELECT * FROM broker_transfer_lines WHERE movement_id = ?`).get(t.id) as TransferLine;
    deleteMovements([t.id], dbHandle);
    if (assigned.restored.includes(t.id)) restoreLine({ ...kept, signed_minor: t.signed_coins }, dbHandle);
    console.log(`${t.broker} transfer ${t.id}, matched to a bank line of ${t.line.bank_day}, withdrawn: another line that fits its mail of ${t.mail_day} was listed, so the mail decides again`);
    settledBrokers.add(t.broker);
  }
  for (const t of settled) {
    const line = assigned.listed_mail_transfers.get(t.id);
    if (line == null && t.goal_alone) {
      closeClaim.run(t.id);
      continue;
    }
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
