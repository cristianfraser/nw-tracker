/**
 * Card payment lines the app planted before the bank listed the payment, and their replacement
 * by the bank's own line (migration 232, `cc_planted_payment_lines`).
 *
 * A card's owed balance comes only from the bank's card lines; a `pago_tarjeta` transfer's card
 * leg is inert. So when the app knows of a payment before the bank lists it — a receipt mail
 * (`santanderCcPaymentReceipts.ts`), a payment entered by hand (`ccManualPayments.ts`), the PAGO
 * the facturado-financing matcher plants on a paid card (`cards/lineWrites.ts`) — it plants
 * the card's credit line in a web-paste bucket (`billingMonthForPlantedPayment`) and records it here, keyed by line, with
 * the import batch kind that planted it as `source`.
 *
 * The receipt path builds its line byte-identical to the feed's row, so the feed's one-shot key
 * already pairs it. A payment made at a branch has no such template: the bank may list it as
 * «PAGO», «ABONO …» or anything else. So when a bank listing (feed, paste — never a planting
 * import) brings a credit payment row with the same currency and amount (to the currency's
 * smallest coin) dated from the planted day to `MATCH_WINDOWS.planted_payment` days later, one to
 * one, the listing line planner (`cards/listingLinePlan.ts` pass 4d) restates the planted line with
 * the bank's row: its id, flow and arrival stay, its wording becomes the bank's. A payment planted
 * after the bank already listed it: the bank's row stands on its own line, so the planted line
 * folds into it (one payment, the earlier arrival's assignments winning). Every way (same key,
 * reworded, folded) the registration goes and a manual payment is stamped confirmed
 * ({@link settlePlantedPaymentsOfListing}). Several candidates on either side: nothing pairs, reported.
 */
import { minorAmountSql } from "./moneySql.js";
import { toMinorIn, roundToMinorIn } from "./displayUnits.js";
import { db } from "./db.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { isCcPaymentOrUsdDebtAbonoMerchant } from "./ccPaymentLines.js";
import { dayWithinWindow, parseDdMmYyToIso } from "nw-tracker-contracts";
import { MATCH_WINDOWS } from "./matching/windows.js";
import { sameCoin } from "./matching/money.js";
import { listCcStatementsForAccount } from "./ccStatementsDb.js";
import { isStatementSourceKind } from "./ccStatementSourceKind.js";
import { lastPostingDayOf } from "./checkingTransferLegReconcile.js";

/** Import batch kinds that plant a payment line (never matched against themselves). */
export const PLANTING_BATCH_KINDS = ["cc_santander_receipt", "cc_manual_payment", "cc_financing_payment"] as const;
export type PlantingBatchKind = (typeof PLANTING_BATCH_KINDS)[number];

export function isPlantingBatchKind(kind: string): kind is PlantingBatchKind {
  return (PLANTING_BATCH_KINDS as readonly string[]).includes(kind);
}

// A bank lists a payment the day it was made or later — never earlier (`MATCH_WINDOWS.planted_payment`).

export type PlantedPaymentRow = {
  line_id: number;
  account_id: number;
  source: PlantingBatchKind;
  currency: string;
  amount: number;
  paid_on: string;
};

export type PlantedPaymentReplacement = {
  planted_line_id: number;
  /** The bank's line: the planted line itself, restated in place with the bank's row. */
  bank_line_id: number;
  bank_line_merchant: string;
  bank_line_date: string;
  amount: number;
  currency: string;
  source: PlantingBatchKind;
};

export type PlantedPaymentConfirmation = {
  planted_line_id: number;
  bank_line_merchant: string;
  amount: number;
  currency: string;
  source: PlantingBatchKind;
};

export type PlantedPaymentAmbiguity = {
  bank_line_merchant: string;
  bank_line_date: string;
  amount: number;
  currency: string;
  planted_line_ids: number[];
};

export type PlantedPaymentMatchResult = {
  replaced: PlantedPaymentReplacement[];
  confirmed_in_place: PlantedPaymentConfirmation[];
  ambiguous: PlantedPaymentAmbiguity[];
};


/** A payment as a document states it: its currency, its amount in it (positive) and its ISO day. */
export type PaymentFacts = { currency: string; amount: number; date: string };

/**
 * The one rule that says a bank's payment is a planted payment: same currency, the same amount to
 * the currency's coin, dated inside `MATCH_WINDOWS.planted_payment` of the planted day. The import
 * pairing and the statement reconcile both ask it (the wording is the caller's candidate filter).
 */
export function plantedPaymentFits(planted: Pick<PlantedPaymentRow, "currency" | "amount" | "paid_on">, payment: PaymentFacts): boolean {
  if (payment.currency !== planted.currency || !sameCoin(payment.amount, planted.amount, planted.currency)) return false;
  return dayWithinWindow(planted.paid_on, payment.date, MATCH_WINDOWS.planted_payment);
}

/**
 * A credit line that pays the card: the payment classifiers (PAGO, MONTO CANCELADO, ABONO, ABONO
 * DE DIVISAS) or any wording that opens with PAGO / ABONO — the bank's rendering of a payment made
 * at a branch is not known in advance. The credit sign and the exact amount do the rest.
 */
export function isPaymentLikeCreditMerchant(merchant: string | null | undefined): boolean {
  const m = String(merchant ?? "").trim().toUpperCase().replace(/\s+/g, " ");
  if (!m) return false;
  return isCcPaymentOrUsdDebtAbonoMerchant(m) || /^(PAGO|ABONO)\b/.test(m);
}

export function listPlantedPaymentLines(accountId: number): PlantedPaymentRow[] {
  return db
    .prepare(
      `SELECT line_id, account_id, source, currency, ${minorAmountSql("amount_minor", "currency")} AS amount, paid_on
       FROM cc_planted_payment_lines WHERE account_id = ? ORDER BY paid_on, line_id`
    )
    .all(accountId) as PlantedPaymentRow[];
}

/**
 * Whether the statement that lists a payment made on `paidOn` is missing while a later one of its currency is
 * on file (another currency's says nothing of it: the two of one close can arrive apart).
 * What the card owes is reckoned from its last close, which already counts that payment: planted in the
 * open bucket it would be taken off a second time. A payment whose own statement is on file and does
 * not list it is another matter (the two disagree), and is planted.
 */
export function paymentOnMissingStatement(accountId: number, currency: string, paidOn: string): boolean {
  const lastDay = lastPostingDayOf(paidOn);
  const statements = listCcStatementsForAccount(accountId).filter((st) => isStatementSourceKind(st.source_kind) && st.currency === currency);
  if (!statements.some((st) => st.statement_date_iso >= lastDay)) return false;
  const billed = (day: string): boolean =>
    statements.some((st) => {
      // A statement that states no first day may be the one: then nothing is known to be missing.
      const from = parseDdMmYyToIso(st.period_from ?? "");
      return (from == null || from <= day) && day <= st.statement_date_iso;
    });
  return !billed(paidOn) || !billed(lastDay);
}

/** The account's web-paste bucket lines carrying this dedupe key. */
function webPasteLineIdsForDedupeKey(accountId: number, dedupeKey: string): number[] {
  return (
    db
      .prepare(
        `SELECT l.id FROM cc_statement_lines l
         JOIN cc_statements s ON s.id = l.statement_id
         WHERE s.account_id = ? AND s.source_kind = 'listing_open' AND l.dedupe_key = ?
         ORDER BY l.id`
      )
      .all(accountId, dedupeKey) as { id: number }[]
  ).map((r) => r.id);
}

export type PlantedLineRecord =
  /** This planting wrote the line and it is now registered. */
  | { kind: "planted"; line_id: number }
  /** An earlier planting of the same payment already wrote it (a re-run). */
  | { kind: "already_planted"; line_id: number }
  /** The bank's identical listing was already on file: the import deduped onto it. */
  | { kind: "bank_line_on_file"; line_id: number; merchant: string }
  /** Nothing carries the key: the import skipped the line as the fuzzy twin of a line on file. */
  | { kind: "not_written" };

/**
 * Register the line a planting import (`inserted`: it wrote a line) left under `dedupeKey`, and
 * say what happened to it.
 */
export function recordPlantedPaymentLine(
  accountId: number,
  source: PlantingBatchKind,
  payment: { currency: string; amount: number; paid_on: string },
  dedupeKey: string,
  inserted: boolean
): PlantedLineRecord {
  const ids = webPasteLineIdsForDedupeKey(accountId, dedupeKey);
  const plantedSel = db.prepare(`SELECT line_id FROM cc_planted_payment_lines WHERE line_id = ?`);
  const already = ids.find((id) => plantedSel.get(id) != null);
  const unplanted = ids.filter((id) => id !== already);
  if (inserted) {
    const lineId = unplanted[unplanted.length - 1];
    if (lineId == null) throw new Error(`Account ${accountId}: planted payment line ${dedupeKey} is not on file`);
    db.prepare(
      `INSERT INTO cc_planted_payment_lines (line_id, account_id, source, currency, amount_minor, paid_on)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(lineId, accountId, source, payment.currency, toMinorIn(payment.amount, payment.currency), payment.paid_on);
    return { kind: "planted", line_id: lineId };
  }
  if (already != null) return { kind: "already_planted", line_id: already };
  const bankLineId = unplanted[0];
  if (bankLineId == null) return { kind: "not_written" };
  const row = db.prepare(`SELECT merchant FROM cc_statement_lines WHERE id = ?`).get(bankLineId) as {
    merchant: string | null;
  };
  return { kind: "bank_line_on_file", line_id: bankLineId, merchant: row.merchant ?? "" };
}

/**
 * Stamp the manual payment a planted line stood for as confirmed by the bank (a no-op for a
 * receipt-planted line: its confirmation is the checking debit's). Matched by card, currency,
 * amount and payment day, since line ids change.
 */
export function confirmManualPaymentForPlanted(planted: PlantedPaymentRow, bankMerchant: string): void {
  if (planted.source !== "cc_manual_payment") return;
  db.prepare(
    `UPDATE cc_manual_payments
     SET confirmed_on = ?, confirmed_by_line_merchant = ?
     WHERE id = (
       SELECT id FROM cc_manual_payments
       WHERE card_account_id = ? AND currency = ? AND amount_minor = ? AND paid_on = ?
         AND confirmed_on IS NULL
       ORDER BY id LIMIT 1
     )`
  ).run(chileCalendarTodayYmd(), bankMerchant, planted.account_id, planted.currency, roundToMinorIn(planted.amount, planted.currency), planted.paid_on);
}

/**
 * {@link confirmManualPaymentForPlanted} for a payment the card already shows otherwise (a line of its
 * day and money, a statement's header): it has no planted line.
 */
export function confirmManualPaymentHeldElsewhere(planted: PlantedPaymentRow): void {
  confirmManualPaymentForPlanted(planted, "(fuzzy twin on file)");
  if (planted.source === "cc_manual_payment") db.prepare(`UPDATE cc_manual_payments SET planted_line_id = NULL WHERE planted_line_id = ?`).run(planted.line_id);
}

/** A planted payment line the listing planner paired with a bank row (`cards/listingLinePlan.ts` pass 1 or 4d), or folded into the bank's own line (4d). */
export type PlantedPaymentPaired = {
  line_id: number;
  /** The line the payment stands on now: the planted line itself (restated), or the bank's own payment line it folds into. */
  bank_line_id: number;
  /** The bank's row was the planted line's own key (identical rendering): confirmed in place. */
  same_key: boolean;
  merchant: string;
  date: string;
};

/**
 * The planted payments a bank listing settled, after its rows are written: the planner restated
 * each paired planted line with the bank's row (its id, flow and arrival kept), so the line is the
 * bank's own now — its registration goes (a kept registration would pair again) and a manual
 * payment is stamped confirmed. Nothing is deleted.
 */
export function settlePlantedPaymentsOfListing(
  accountId: number,
  paired: readonly PlantedPaymentPaired[],
  ambiguous: readonly PlantedPaymentAmbiguity[]
): PlantedPaymentMatchResult {
  const result: PlantedPaymentMatchResult = { replaced: [], confirmed_in_place: [], ambiguous: [...ambiguous] };
  if (paired.length === 0) return result;
  const planted = new Map(listPlantedPaymentLines(accountId).map((p) => [p.line_id, p]));
  const unregister = db.prepare(`DELETE FROM cc_planted_payment_lines WHERE line_id = ?`);
  for (const p of paired) {
    const row = planted.get(p.line_id);
    if (!row) throw new Error(`Account ${accountId}: line ${p.line_id} was paired as a planted payment but is not registered`);
    confirmManualPaymentForPlanted(row, p.merchant);
    unregister.run(p.line_id);
    if (p.same_key) {
      result.confirmed_in_place.push({ planted_line_id: p.line_id, bank_line_merchant: p.merchant, amount: row.amount, currency: row.currency, source: row.source });
    } else {
      result.replaced.push({
        planted_line_id: p.line_id,
        bank_line_id: p.bank_line_id,
        bank_line_merchant: p.merchant,
        bank_line_date: p.date,
        amount: row.amount,
        currency: row.currency,
        source: row.source,
      });
    }
  }
  return result;
}

/**
 * A planted payment line and a statement's line for the same payment: a credit payment line in
 * the same currency, same amount, dated from the planted day to the window's end — whatever the
 * statement's wording.
 */
export function plantedPaymentMatchesStatementLine(
  planted: PlantedPaymentRow,
  stmt: { merchant: string | null; transaction_date: string | null; posting_date: string | null; amount: number | null; currency: string }
): boolean {
  if (!isPaymentLikeCreditMerchant(stmt.merchant)) return false;
  const raw = stmt.amount;
  if (raw == null || raw >= 0) return false;
  const iso = parseDdMmYyToIso(String(stmt.transaction_date ?? "")) ?? parseDdMmYyToIso(String(stmt.posting_date ?? ""));
  if (!iso) return false;
  return plantedPaymentFits(planted, { currency: stmt.currency, amount: -raw, date: iso });
}
