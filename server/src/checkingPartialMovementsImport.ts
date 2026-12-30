
import { minorAmountSql } from "./moneySql.js";
import { insertBankPesoMovement, movementWrite, restateBankRowDocument } from "./movementWrites.js";
import { db } from "./db.js";
import { resettleOpenBankHistoryGaps } from "./bankHistoryGaps.js";
import { chileWallClockAt } from "./chileDate.js";
import { bankPostedOn, occurredOnBasis, recordBankPosting, redateMovementKeepingBankDay } from "./movementBankPostings.js";
import { brokerPrintedIn } from "./brokerBankLines.js";
import { printExplains } from "./brokerMoneyLines.js";
import { dailyListingFacts, stateBankLineOnRow } from "./movementListingFacts.js";
import { normalizeForPartialMatch, partialDescriptionsMatch, cartolaRowsOf } from "./checkingCartolaPartialReconcile.js";
import { claimTransferLegForBankRow, loadTransferLegs, postingWindowStartOf, recordTransferLegCounterpart } from "./checkingTransferLegReconcile.js";
import { priorChileBankDayYmd } from "./marketHolidays.js";
import { applyMailTransferVerdicts, matchedMailTransfers, openMailTransfers } from "./brokerMailTransfers.js";
import { assignTransferLegs } from "./transferLegAssignment.js";
import { confirmSyntheticRetiroForTransferLeg } from "./fintualSyntheticRetiros.js";
import { confirmSyntheticCcPaymentForTransferLeg } from "./santanderSyntheticCcPayments.js";
import { checkingMovementFlowKind } from "./checkingBankCharges.js";
import { maxFirstSeenSeq, movementArrivesAs, orderListingStamps } from "./flows/flowFirstSeen.js";
import { DEFAULT_LISTING_ORDER, type ListingOrder } from "nw-tracker-contracts";
import {
  confirmTransferNoticeMovement,
  confirmTransferNoticeMovementForTransferLeg,
  findTransferNoticeMovementForBankRow,
} from "./transferNoticeMovements.js";

import { partialMovementNote, type PartialBankMovement } from "./partialBankMovement.js";

export { partialMovementNote, type PartialBankMovement } from "./partialBankMovement.js";

/** The rows of an account a daily listing's line is stated on, by the line's key. */
const keyRows = db.prepare(
  `SELECT m.id FROM flow_evidence e JOIN movements m ON m.id = e.source_row_id
   WHERE e.source_table = 'movements' AND e.source_kind = 'daily_listing' AND e.document_key = ? AND m.account_id = ? ORDER BY m.id`
);

/**
 * The daily-listing row on file that `mv` lists again under other text, unless this listing already
 * accounts for it: of the rows it matches, the one whose text is closest (the longest), and whether
 * the listing's text is longer (more informative: only then is the row restated).
 */
function relistedDailyRow(accountId: number, mv: PartialBankMovement, claimed: ReadonlySet<number>): { id: number; longer: boolean } | null {
  const rows = db
    .prepare(
      `SELECT m.id, e.stated_description AS description, e.stated_document_no AS document_no FROM movements m
       JOIN flow_evidence e ON e.source_table = 'movements' AND e.source_row_id = m.id AND e.source_kind = 'daily_listing'
       WHERE m.account_id = ? AND e.stated_on = ? AND ${minorAmountSql("m.amount_minor", "m.currency")} = ? AND m.currency = 'clp' -- convention-ok: the daily checking listing is in pesos
       ORDER BY m.id`
    )
    .all(accountId, mv.occurred_on, mv.amount_clp) as { id: number; description: string | null; document_no: string | null }[];
  const doc = String(mv.document_no ?? "").trim();
  const len = (d: string) => normalizeForPartialMatch(d).length;
  const hit = rows
    .filter((r) => !claimed.has(r.id) && (r.document_no ?? "") === doc && r.description != null && partialDescriptionsMatch(r.description, mv.description))
    .sort((a, b) => len(b.description!) - len(a.description!) || a.id - b.id)[0];
  return hit ? { id: hit.id, longer: len(mv.description) > len(hit.description!) } : null;
}

/** A row on file takes the words, the flow kind and the evidence of the line that lists it. */
function restateDailyRow(movementId: number, mv: PartialBankMovement): void {
  const note = partialMovementNote(mv);
  restateBankRowDocument(movementId, { note, flowKind: checkingMovementFlowKind(mv.description, mv.amount_clp) });
  stateBankLineOnRow(movementId, { documentKey: note, listed: dailyListingFacts(mv) }, db);
  db.prepare(`UPDATE flows SET description = ? WHERE id = (SELECT flow_id FROM movements WHERE id = ?)`).run(note, movementId);
}

/** One imported/skipped flow, surfaced to the UI so the import result lists the actual movements. */
export type ImportFlowItem = {
  occurred_on: string;
  description: string;
  amount_clp: number;
};

export type SkippedImportFlowReason =
  | "duplicate"
  | "superseded_by_cartola"
  | "superseded_by_transfer"
  /** A credit already written from the transfer's mail (`transfer_notice_movements`). */
  | "superseded_by_mail"
  | "already_present"
  /** A row on file the cartola restated in place (the daily listing's row of the movement). */
  | "restated";

export type SkippedImportFlowItem = ImportFlowItem & { reason: SkippedImportFlowReason };

export type PartialMovementsImportResult = {
  inserted: number;
  /** Rows on file the listing printed again under other text (a pending row settled), restated in place. */
  restated: number;
  skipped_duplicate: number;
  skipped_superseded_by_cartola: number;
  skipped_superseded_by_transfer: number;
  skipped_superseded_by_mail: number;
  inserted_flows: ImportFlowItem[];
  skipped_flows: SkippedImportFlowItem[];
};

/** When the listing was read: the feeder's download time, or the moment the user pasted/uploaded it. */
export type PartialListingFetch = { fetchedAt: Date };

/**
 * The day a listed row's money moved, as far as the listing can tell: its posting date, except
 * that Santander's bank day ends at 14:00 and a movement after the cutoff is listed under the
 * NEXT workday — a row dated after the day the listing was read happened on or before that day,
 * and the read is usually the same evening (the nightly fetch at 22:30), so it takes the fetch
 * day. Rows dated on or before the fetch day keep their date.
 */
function partialRowOccurredOn(bankDate: string, fetchDay: string): string {
  return bankDate > fetchDay ? fetchDay : bankDate;
}

/**
 * A row on file that a listing read before its bank day also shows: its money had moved by that read, so the row takes
 * the read's day as it would have, had this listing come first. Only from its bank day or from a later read's: a day a
 * mail, a receipt or a person stated stays. A transfer does so when the app paired it by itself from this row, whose
 * day it has, and the row its undo gives back with it.
 */
function dateByEarlierRead(movementId: number, accountId: number, fetchDay: string): void {
  const { occurred_on, account_id } = db.prepare(`SELECT occurred_on, account_id FROM movements WHERE id = ?`).get(movementId) as { occurred_on: string; account_id: number | null };
  const bankDay = bankPostedOn(movementId, accountId);
  if (fetchDay >= occurred_on || (occurred_on !== bankDay && occurredOnBasis(movementId, accountId) !== "fetch")) return;
  if (account_id == null) {
    const paired = db
      .prepare(
        `UPDATE movement_mirror_merges SET out_occurred_on = ?
         WHERE transfer_movement_id = ? AND automatic = 1 AND out_occurred_on = ? AND (SELECT from_account_id FROM movements WHERE id = transfer_movement_id) = ?`
      )
      .run(fetchDay, movementId, occurred_on, accountId).changes;
    if (paired === 0) return;
  }
  redateMovementKeepingBankDay({ movementId, accountId, occurredOn: fetchDay, bankPostedOn: bankDay, basis: "fetch" });
}

/** The Chile calendar day of the instant a listing was read. */
function listingFetchDay(fetch: PartialListingFetch): string {
  if (!(fetch.fetchedAt instanceof Date) || !Number.isFinite(fetch.fetchedAt.getTime())) {
    throw new Error(`A listing's fetch instant must be a valid date, got ${String(fetch.fetchedAt)}`);
  }
  return chileWallClockAt(fetch.fetchedAt).ymd;
}

/**
 * Insert the rows of a recent-movements listing the ledger does not hold yet. A row the bank
 * dated after the fetch day ({@link partialRowOccurredOn}) is stored on the fetch day with its
 * bank date as its posting day on the account (`movement_bank_postings`), which every
 * reconciliation against a bank document reads; everything that identifies the row (the note
 * key, the cartola and transfer-leg matching, the mail supersede) keeps the bank date.
 */
export function importCheckingPartialMovements(
  accountId: number,
  movements: PartialBankMovement[],
  fetch: PartialListingFetch,
  /** The order `movements` are listed in (`listingOrder.ts`); its new rows are stamped oldest first. */
  listingOrder: ListingOrder = DEFAULT_LISTING_ORDER
): PartialMovementsImportResult {
  const fetchDay = listingFetchDay(fetch);
  // One movement write: the expense deposit links re-sync once, when the listing is in.
  return movementWrite(() => importPartialMovements(accountId, movements, fetchDay, listingOrder));
}

function importPartialMovements(
  accountId: number,
  movements: PartialBankMovement[],
  fetchDay: string,
  listingOrder: ListingOrder
): PartialMovementsImportResult {
  let inserted = 0;
  let restated = 0;
  let skipped_duplicate = 0;
  let skipped_superseded_by_cartola = 0;
  let skipped_superseded_by_transfer = 0;
  let skipped_superseded_by_mail = 0;
  const inserted_flows: ImportFlowItem[] = [];
  const skipped_flows: SkippedImportFlowItem[] = [];
  const consumedMailMovements = new Set<number>();
  const flowOf = (mv: PartialBankMovement): ImportFlowItem => ({
    occurred_on: mv.occurred_on,
    description: mv.description,
    amount_clp: mv.amount_clp,
  });

  const insertedIds: number[] = [];
  /** Rows on file this listing already accounts for: N identical rows in one listing are N movements. */
  const claimedRows = new Set<number>();
  const tx = db.transaction(() => {
    const stampsSince = maxFirstSeenSeq();
    // First the rows this listing prints exactly as on file: they claim their rows before any other
    // row of the listing is matched loosely against them.
    const exactOnFile = movements.map((mv) => {
      const row = (keyRows.all(partialMovementNote(mv), accountId) as { id: number }[]).find((r) => !claimedRows.has(r.id));
      if (row != null) {
        claimedRows.add(row.id);
        dateByEarlierRead(row.id, accountId, fetchDay);
      }
      return row != null;
    });
    const superseded = movements.map((mv, i) => {
      const listed = exactOnFile[i] ? [] : cartolaRowsOf(accountId, mv);
      const row = listed.find((id) => !claimedRows.has(id));
      if (row != null) {
        claimedRows.add(row);
        dateByEarlierRead(row, accountId, fetchDay);
      }
      return listed.length > 0;
    });
    // A row on file the bank lists again under other text (a pending movement settled: the same
    // bank day, pesos and document, a description one is a prefix of — `partialDescriptionsMatch`)
    // is that row, never a second one.
    const relistedAs = movements.map((mv, i) => {
      const relisted = exactOnFile[i] || superseded[i] ? null : relistedDailyRow(accountId, mv, claimedRows);
      if (relisted != null) {
        claimedRows.add(relisted.id);
        dateByEarlierRead(relisted.id, accountId, fetchDay);
      }
      return relisted;
    });
    // Then the transfers on file the rows left list.
    const open = openMailTransfers(accountId);
    const isOpen = new Set(open.map((t) => t.id));
    const explained = printExplains();
    const assigned = assignTransferLegs(
      movements.flatMap((mv, i) =>
        exactOnFile[i] || superseded[i] || relistedAs[i] != null
          ? []
          : [
              {
                key: i,
                description: mv.description,
                document_no: mv.document_no,
                bank_day: mv.occurred_on,
                stored_day: partialRowOccurredOn(mv.occurred_on, fetchDay),
                signed_coins: mv.amount_clp,
                printed: brokerPrintedIn(mv.description),
                window_start: priorChileBankDayYmd(mv.occurred_on) ?? mv.occurred_on,
                stated_day_window_start: postingWindowStartOf(mv.occurred_on),
                no_mail_transfer: explained(mv.description),
              },
            ]
      ),
      loadTransferLegs(accountId).filter((l) => !isOpen.has(l.id)),
      open,
      matchedMailTransfers(accountId)
    );
    const known = applyMailTransferVerdicts(accountId, assigned);
    for (const [i, mv] of movements.entries()) {
      const note = partialMovementNote(mv);
      if (exactOnFile[i]) {
        skipped_duplicate += 1;
        skipped_flows.push({ ...flowOf(mv), reason: "duplicate" });
        continue;
      }
      if (superseded[i]) {
        skipped_superseded_by_cartola += 1;
        skipped_flows.push({ ...flowOf(mv), reason: "superseded_by_cartola" });
        continue;
      }
      // A longer rendering restates its row in place; a shorter or equal one writes nothing (no flip-flop).
      const relisted = relistedAs[i];
      if (relisted != null && !relisted.longer) {
        skipped_duplicate += 1;
        skipped_flows.push({ ...flowOf(mv), reason: "duplicate" });
        continue;
      }
      if (relisted != null) {
        restateDailyRow(relisted.id, mv);
        restated += 1;
        skipped_flows.push({ ...flowOf(mv), reason: "restated" });
        continue;
      }
      const transferLegId = assigned.leg_of.get(i);
      if (transferLegId != null) {
        dateByEarlierRead(transferLegId, accountId, fetchDay);
        claimTransferLegForBankRow(transferLegId, accountId, mv.occurred_on, { documentKey: note, listed: dailyListingFacts(mv) });
        recordTransferLegCounterpart(transferLegId, accountId, mv.description);
        // The bank listed the money a synthesized retiro / card-payment / transfer-mail transfer promised —
        // stamp it confirmed (no-op for ordinary manual transfer legs).
        confirmSyntheticRetiroForTransferLeg(transferLegId, mv.occurred_on, "ultimos_xlsx");
        confirmSyntheticCcPaymentForTransferLeg(transferLegId, mv.occurred_on, "ultimos_xlsx");
        confirmTransferNoticeMovementForTransferLeg(transferLegId, mv.occurred_on, "ultimos_xlsx", mv.description);
        skipped_superseded_by_transfer += 1;
        skipped_flows.push({ ...flowOf(mv), reason: "superseded_by_transfer" });
        continue;
      }
      // Already written from the transfer's mail during the day: keep that row (the mail's day is
      // when the money arrived) and record the bank's day as its posting day.
      const mailMovementId = findTransferNoticeMovementForBankRow(accountId, mv.occurred_on, mv.amount_clp, consumedMailMovements);
      if (mailMovementId != null) {
        consumedMailMovements.add(mailMovementId);
        confirmTransferNoticeMovement(mailMovementId, accountId, mv.occurred_on, "ultimos_xlsx", mv.description);
        // The bank's row from now on: a later listing finds it by its line and a cartola restates it.
        restateDailyRow(mailMovementId, mv);
        skipped_superseded_by_mail += 1;
        skipped_flows.push({ ...flowOf(mv), reason: "superseded_by_mail" });
        continue;
      }
      const occurredOn = partialRowOccurredOn(mv.occurred_on, fetchDay);
      const id = insertBankPesoMovement({
        accountId,
        amount: mv.amount_clp,
        occurredOn,
        note,
        flowKind: checkingMovementFlowKind(mv.description, mv.amount_clp),
        listed: dailyListingFacts(mv),
      });
      movementArrivesAs(id, known.get(i));
      if (occurredOn !== mv.occurred_on) recordBankPosting(id, accountId, mv.occurred_on, db, "fetch");
      inserted += 1;
      claimedRows.add(id);
      insertedIds.push(id);
      inserted_flows.push(flowOf(mv));
    }
    // Written in printed order; stamped in the listing's time order.
    const flowIdOf = db.prepare(`SELECT flow_id FROM movements WHERE id = ?`);
    const flowIds = insertedIds
      .map((id) => (flowIdOf.get(id) as { flow_id: number | null } | undefined)?.flow_id)
      .filter((f): f is number => f != null);
    orderListingStamps(flowIds, listingOrder, stampsSince);
    resettleOpenBankHistoryGaps([accountId], `listing read ${fetchDay}`);
  });
  tx();
  return {
    inserted,
    restated,
    skipped_duplicate,
    skipped_superseded_by_cartola,
    skipped_superseded_by_transfer,
    skipped_superseded_by_mail,
    inserted_flows,
    skipped_flows,
  };
}
