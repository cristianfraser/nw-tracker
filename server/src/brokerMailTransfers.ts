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
 */
import type { Database } from "better-sqlite3";
import { bankDocumentsCover } from "./bankDataCoverage.js";
import type { BrokerSlug } from "./brokerSlug.js";
import { settleCashOpeningsOfBroker } from "./cashOpeningBalances.js";
import { chileCalendarAddDays } from "./chileDate.js";
import { bankDateMatchesTransferDate } from "./checkingTransferLegReconcile.js";
import { db } from "./db.js";
import { flowHoldsAssignments } from "./flows/mirrorLegFlows.js";
import { MATCH_WINDOWS } from "./matching/windows.js";
import { deleteMovements, restateMovementDay } from "./movementWrites.js";
import type { MailTransferVerdicts, OpenMailTransfer } from "./transferLegAssignment.js";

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
    ...deposits.map(({ amount_minor, ...d }) => ({ ...d, first_day: chileCalendarAddDays(d.mail_day, -MATCH_WINDOWS.mirror_pair.daysAfter), signed_coins: -amount_minor })),
    // A wire never posts before it is paid.
    ...retiros.map(({ amount_minor, ...r }) => ({
      ...r,
      broker: "fintual" as const,
      first_day: r.mail_day,
      last_day: chileCalendarAddDays(r.mail_day, MATCH_WINDOWS.broker_settlement.daysAfter),
      signed_coins: amount_minor,
    })),
  ];
}

/** What a person filed on the transfer would go with it, or a tax settlement names it. */
function heldByAPerson(movementId: number, dbHandle: Database): boolean {
  const { flow_id } = dbHandle.prepare(`SELECT flow_id FROM movements WHERE id = ?`).get(movementId) as { flow_id: number | null };
  if (flow_id != null && flowHoldsAssignments(flow_id, dbHandle)) return true;
  return ["f22_settlements", "us_f1040_settlements"].some((t) => dbHandle.prepare(`SELECT 1 FROM ${t} WHERE movement_id = ?`).get(movementId) !== undefined);
}

/**
 * Writes what the assignment decided of the open transfers. Call it before the lines are claimed or
 * written. One a person filed something on is not withdrawn: it stays unlisted, which its overdue
 * condition reports (`retiroUnlistedCondition.ts`).
 */
export function applyMailTransferVerdicts(accountId: number, assigned: MailTransferVerdicts, dbHandle: Database = db): void {
  if (assigned.listed_mail_transfers.size === 0 && assigned.withdrawn.length === 0) return;
  const settled = openMailTransfers(accountId, dbHandle).filter((t) => assigned.listed_mail_transfers.has(t.id) || (assigned.withdrawn.includes(t.id) && !heldByAPerson(t.id, dbHandle)));
  for (const t of settled) {
    const lineDay = assigned.listed_mail_transfers.get(t.id);
    if (lineDay == null) {
      deleteMovements([t.id], dbHandle);
      console.log(`${t.broker} transfer ${t.id}, written from its mail of ${t.mail_day}, withdrawn: several bank lines or transfers fit, so the mail is for a person`);
      continue;
    }
    restateMovementDay(t.id, transferDayOfLine(lineDay, t.mail_day), dbHandle);
    // A retiro's record is confirmed where its leg is claimed (`confirmSyntheticRetiroForTransferLeg`).
    dbHandle.prepare(`UPDATE broker_deposit_mail_claims SET unlisted_mail_day = NULL, unlisted_window_end = NULL WHERE movement_id = ?`).run(t.id);
  }
  for (const broker of new Set(settled.map((t) => t.broker))) settleCashOpeningsOfBroker(broker);
}

export type UnlistedDeposit = { movement_id: number; broker: BrokerSlug; mail_day: string; window_end: string };

/** The deposits no bank document lists although the account's documents cover every day their debit may have. */
export function listOverdueUnlistedDeposits(today: string): UnlistedDeposit[] {
  const rows = db
    .prepare(
      `SELECT c.movement_id, c.broker, c.unlisted_mail_day AS mail_day, c.unlisted_window_end AS window_end, m.from_account_id
       FROM broker_deposit_mail_claims c JOIN movements m ON m.id = c.movement_id
       WHERE c.unlisted_mail_day IS NOT NULL ORDER BY c.unlisted_mail_day, c.movement_id`
    )
    .all() as (UnlistedDeposit & { from_account_id: number })[];
  return rows.flatMap(({ from_account_id, ...d }) => (today > d.window_end && bankDocumentsCover(from_account_id, d.mail_day, d.window_end) ? [d] : []));
}
