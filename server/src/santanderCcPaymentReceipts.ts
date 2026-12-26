/**
 * Credit-card payment receipts (`card.payment_receipt`, decoded from Santander's receipt e-mails
 * by ingest — `ingest/src/santander/paymentReceipts.ts`) → the checking → card payment in the
 * ledger.
 *
 * The receipt mail («Pago Deuda Nacional TCR» for the CLP debt, «Comprobante Pago (abono) de la
 * deuda facturada en dolares» for the USD debt) is the bank's own confirmation of a card
 * payment: the pesos that left checking, the payment date, the card and — for the dollar abono —
 * the USD amount. What follows depends on what the bank's own documents have delivered:
 *
 * - **They do not settle its whole posting window yet** (the payment day through the next business
 *   day, `lastPostingDayOf`; a listing settles only the days before it was read, a cartola through
 *   its closing day): the bank can still post it on a day no document has spoken for, so the `pago_tarjeta`
 *   transfer checking → card master is SYNTHESIZED from the receipt, dated the payment day, and the
 *   card's own credit line («PAGO» / «ABONO DE DIVISAS», exactly the row the card feed will list)
 *   is planted in the open web-paste bucket, so the checking balance, the deposits line and the
 *   owed walk all read the payment during the day. The bank's later listings confirm rather than
 *   duplicate: the xlsx/cartola debit dedupes as `superseded_by_transfer` (and stamps the
 *   confirmation row `santanderSyntheticCcPayments` records), the feed's credit line lands on the
 *   one-shot dedupe key. The mirror converter then finds no single-leg debit to pair. Until that
 *   confirmation the transfer is in no sum held to a bank document (`bankListedSql`), so a
 *   payment on a cartola's closing day that the bank posts in the next one refuses neither.
 * - **The debit is already imported** at the next workday (a payment after the 14:00 cutoff is
 *   dated by every bank feed at the next workday): the debit is re-dated to the payment day.
 * - **The payment is already a transfer to the card** the bank posted in that window
 *   (`paymentTransfersOnFile`): it is this payment, so nothing is written or awaited, and it is
 *   re-dated like the debit, a converted debit included (its card evidence is found by the card's
 *   credit day, not by the transfer's). Only a hand-entered payment keeps the day its record states.
 * - **It is dated inside a history gap** (`bankHistoryGaps.ts`: months with no cartola between two
 *   on file): written from the receipt like the first case, as a movement of the gap. The balances
 *   printed on both sides of the gap already hold the debit, so it comes off the gap's balancing
 *   entry and the balance after the gap does not change. The missing cartola, when it arrives,
 *   confirms it like any other. The card's own line is not planted when the statement that lists it
 *   is missing and a later one is on file (`paymentOnMissingStatement`).
 * - **They settle every day it can have posted on, and none lists the debit**
 *   (`bankDocumentsSettledThrough`: another amount, another account, a day outside every gap): nothing is written and the receipt is sent again until the document with the debit is
 *   on file. The bank's documents decide the account's balance: the balances of later documents on
 *   file already include the debit, so a transfer written among days they settle would show it twice.
 *
 * A written payment is dated when it happened, across a month boundary too; the bank's
 * posting day lives in `movement_bank_postings`, which is what the cartola checks read (a
 * payment on the 30th that the bank posts on the 1st counts in September's display and in
 * October's cartola). The row's listing facts keep the bank's day (the daily listing's dedupe
 * identity), and the cartola that lists the row restates it in place, its payment day kept and the
 * cartola's day its posting (`checkingCartolaRestate.ts`).
 *
 * The debit is looked for in the account the receipt names (`bank_account_numbers`), «checking» above.
 * Matching is deliberately narrow (same spirit as ccPaymentMirrors): single-leg debit,
 * exact pesos, bank date inside the posting window of the payment date
 * (`bankDateInPostingWindowOf`).
 */
import { minorAmountSql } from "./moneySql.js";
import type {
  CardListingLine,
  CardPaymentReceiptApplyDetails,
  CardPaymentReceiptPayload,
} from "nw-tracker-contracts";

import { importCcListingLines } from "./accountImports.js";

import { resolveMasterAccountIdForImportCardLast4 } from "./ccConsolidatedCards.js";
import { declaredBankAccountId } from "./bankAccountNumbers.js";

import { bankDocumentsSettledThrough } from "./bankDataCoverage.js";
import { movementNotHistoryGapSql, openBankHistoryGapOn, settleBankHistoryGaps } from "./bankHistoryGaps.js";
import { bankDateInPostingWindowOf, lastPostingDayOf } from "./checkingTransferLegReconcile.js";
import { db } from "./db.js";
import { insertMovement } from "./movementWrites.js";
import { BANK_POSTED_ON_SQL, BANK_POSTING_JOIN_SQL, redateMovementKeepingBankDay } from "./movementBankPostings.js";
import { FLOW_KIND_PAGO_TARJETA } from "./movementFlowType.js";
import { listingLineFromCardListingLine } from "./cardListingLines.js";
import { creditCardMasterMetaForAccount, webPasteLineDedupeKey } from "./ccWebPasteParse.js";
import { paymentOnMissingStatement, recordPlantedPaymentLine } from "./ccPlantedPayments.js";
import { recordSyntheticCcPaymentTransfer } from "./santanderSyntheticCcPayments.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import { ddMmYyyyFromIso } from "nw-tracker-contracts";
import { HOME_CURRENCY, isHomeCurrency } from "nw-tracker-contracts/dto/apiConstants";
import { roundToMinorIn, toMinorIn } from "./displayUnits.js";
import { pesosOrDollars } from "./ingestCurrencies.js";
import { IngestRefusal } from "./ingestReceiver.js";

export type ParsedPaymentReceipt = {
  /**
   * The currency of the card debt the receipt pays. Santander's receipts print a peso payment or a
   * dollar one (`amount_usd`), so the ingest edge narrows it to those two (`applyCardPaymentReceipt`).
   */
  kind: string;
  /** The account the pesos left: a cuenta vista pays a card as well as the checking account. */
  paid_from_account_id: number;
  /** Real payment date (YYYY-MM-DD) printed in the receipt. */
  paid_on: string;
  /** Pesos leaving the bank account — the CLP payment amount, or the USD payment's peso equivalent. */
  amount_clp: number;
  amount_usd: number | null;
  card_last4: string | null;
};

export type ReceiptApplyStatus = CardPaymentReceiptApplyDetails["status"];

export type ReceiptApplyResult = {
  receipt: ParsedPaymentReceipt;
  status: ReceiptApplyStatus;
  movement_id: number | null;
  detail: string;
};

type CandidateRow = { id: number; occurred_on: string };

/** "3204518" → "3.204.518"; "412.35" with 2 decimals → "412,35" — the feed's `Importe` conventions. */
function santanderImporteToken(amount: number, decimals: 0 | 2): string {
  const fixed = amount.toFixed(decimals);
  const [intPart, fraction] = fixed.split(".");
  const grouped = intPart!.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return fraction != null ? `${grouped},${fraction}` : grouped;
}

/**
 * The card's credit line for a receipt, exactly as the Santander feed will list the same payment
 * (merchant «PAGO» / «ABONO DE DIVISAS», dated the payment day, the feed's raw rendering), so the
 * feed row dedupes on the one-shot key. Mirrors `santanderMovementRowToLine` in
 * `ingest/src/santander/cardFeed.ts` for a `Comercio`-less `H` row; a test holds the two together.
 */
export function santanderReceiptCardLine(receipt: {
  paid_on: string;
  amount_clp: number;
  amount_usd: number | null;
}): CardListingLine {
  const isUsd = receipt.amount_usd != null;
  const merchant = isUsd ? "ABONO DE DIVISAS" : "PAGO";
  const importe = isUsd ? santanderImporteToken(receipt.amount_usd!, 2) : santanderImporteToken(receipt.amount_clp, 0);
  const magnitude = isUsd ? Number(receipt.amount_usd!.toFixed(2)) : Math.round(receipt.amount_clp);
  const fecha = ddMmYyyyFromIso(receipt.paid_on);
  return {
    date: receipt.paid_on,
    merchant,
    currency: isUsd ? "usd" : "clp",
    amount: -magnitude,
    raw_text: [fecha, merchant, merchant, importe].join(" "),
    // The feed lists every payment as the holder's.
    holder: "titular",
  };
}

/**
 * Write the payment the receipt describes when no bank row carries it yet: the checking → card
 * transfer (the migration-169 cross-currency shape for the dollar abono — CLP from-leg = the
 * receipt's peso equivalent, USD counter leg = the abono), its provenance row, and the card's own
 * credit line built through the SAME converter the feed import uses, so tomorrow's feed row is
 * byte-identical and dedupes on the one-shot key. All-or-nothing: a card that no master resolves
 * is refused (its statement is not imported yet, or a registry problem — never a guess).
 */
function synthesizeTransferFromReceipt(
  receipt: ParsedPaymentReceipt,
  messageId: string
): { movement_id: number; card_account_id: number; card_line: "planted" | "already present" | "statement_missing" } {
  const last4 = receipt.card_last4;
  if (!last4) throw new IngestRefusal("invalid_payload", `Receipt names no card — cannot synthesize its payment (${messageId})`);
  const cardAccountId = resolveMasterAccountIdForImportCardLast4(last4);
  if (cardAccountId == null) {
    throw new IngestRefusal("undeclared_account", `Receipt names card ·${last4} but no credit-card master resolves it (${messageId})`);
  }
  // A payment of foreign debt: the receipt's foreign amount is its dollar figure, the only one it prints.
  const isUsd = !isHomeCurrency(receipt.kind);
  if (isUsd && receipt.amount_usd == null) {
    throw new IngestRefusal("invalid_payload", `USD receipt without a USD amount — cannot synthesize its payment (${messageId})`);
  }
  const note = isUsd
    ? `Pago tarjeta espejo (divisas: comprobante ${receipt.paid_on} → abono tarjeta ·${last4} US$${receipt.amount_usd!.toFixed(2)})`
    : `Pago tarjeta espejo (comprobante ${receipt.paid_on} → abono tarjeta ·${last4})`;

  const write = db.transaction(() => {
    const movementId = insertMovement({
      fromAccountId: receipt.paid_from_account_id,
      toAccountId: cardAccountId,
      amount: receipt.amount_clp,
      currency: HOME_CURRENCY,
      counterAmount: isUsd ? receipt.amount_usd : null,
      counterCurrency: isUsd ? receipt.kind : null,
      occurredOn: receipt.paid_on,
      note,
      flowKind: FLOW_KIND_PAGO_TARJETA,
    });
    recordSyntheticCcPaymentTransfer(movementId, messageId, receipt.amount_clp, receipt.paid_on);
    claimMovement(messageId, movementId);
    if (paymentOnMissingStatement(cardAccountId, receipt.kind, receipt.paid_on)) return { movement_id: movementId, card_account_id: cardAccountId, card_line: "statement_missing" as const };

    const cardGroup = creditCardMasterMetaForAccount(cardAccountId).cardGroup;
    const line = listingLineFromCardListingLine(santanderReceiptCardLine({
        paid_on: receipt.paid_on,
        amount_clp: receipt.amount_clp,
        amount_usd: isUsd ? receipt.amount_usd! : null,
      })
    );
    const planted = importCcListingLines(cardAccountId, { lines: [line], errors: [] }, "cc_santander_receipt");
    // Registered as planted: a bank listing under other wording replaces it (ccPlantedPayments.ts).
    recordPlantedPaymentLine(
      cardAccountId,
      "cc_santander_receipt",
      {
        currency: receipt.kind,
        amount: isUsd ? Number(receipt.amount_usd!.toFixed(2)) : Math.round(receipt.amount_clp),
        paid_on: receipt.paid_on,
      },
      webPasteLineDedupeKey(cardGroup, line),
      planted.inserted > 0
    );
    return { movement_id: movementId, card_account_id: cardAccountId, card_line: planted.inserted > 0 ? ("planted" as const) : ("already present" as const) };
  });
  const out = write();

  return out;
}

/**
 * Movement `m` stands for no receipt yet (`card_payment_receipt_claims`). A receipt and a movement
 * pair one to one: without it, of two equal payments on consecutive days with one movement on
 * file, both receipts took that movement and the second payment was never written.
 */
const UNCLAIMED_SQL = `NOT EXISTS (SELECT 1 FROM card_payment_receipt_claims claim WHERE claim.flow_id = m.flow_id)`;

/** Records that the receipt stands for the movement, by its flow, which outlives a debit made a transfer. */
function claimMovement(messageId: string, movementId: number): void {
  db.prepare(`INSERT INTO card_payment_receipt_claims (message_id, flow_id) VALUES (?, ?)`).run(messageId, movementFlowId(movementId));
}

/**
 * The movement the receipt stands for, null when it stands for none. A claim whose movement was
 * deleted since is dropped: the payment is no longer on file, and the receipt is applied afresh.
 */
function claimedMovementId(messageId: string): number | null {
  const row = db
    .prepare(
      `SELECT c.flow_id, (SELECT MIN(m.id) FROM movements m WHERE m.flow_id = c.flow_id) AS movement_id
         FROM card_payment_receipt_claims c WHERE c.message_id = ?`
    )
    .get(messageId) as { flow_id: number; movement_id: number | null } | undefined;
  if (row == null) return null;
  if (row.movement_id == null) db.prepare(`DELETE FROM card_payment_receipt_claims WHERE message_id = ?`).run(messageId);
  return row.movement_id;
}

type TransferOnFile = CandidateRow & { bank_posted_on: string; day_is_recorded: boolean };

/**
 * The receipt's payment already on file as a transfer on another day: a `pago_tarjeta` from the
 * paying account to the receipt's card, of its pesos (and its dollars, for a dollar abono), that the
 * bank posted inside the posting window of the payment day. Such a transfer is the debit after the
 * mirror converter took it (`ccPaymentMirrors.ts`, dated the card's credit day, which a statement
 * header may print days off), a payment entered by hand, or a transfer a person wrote. One another
 * receipt stands for, the transfer it wrote included, is never listed.
 *
 * `day_is_recorded`: a hand-entered payment states its own day (`cc_manual_payments`), which the
 * receipt does not move. A converted pair is moved: it is found by the card's credit day
 * (`cardCreditedOnSql`), and the converter keeps a receipt's day when the receipt comes first, so
 * both orders end on the payment day.
 */
function paymentTransfersOnFile(receipt: ParsedPaymentReceipt): TransferOnFile[] {
  if (!receipt.card_last4) return [];
  const cardAccountId = resolveMasterAccountIdForImportCardLast4(receipt.card_last4);
  if (cardAccountId == null) return [];
  const isUsd = !isHomeCurrency(receipt.kind);
  if (isUsd && receipt.amount_usd == null) return [];
  const rows = db
    .prepare(
      `SELECT m.id, m.occurred_on, ${BANK_POSTED_ON_SQL} AS bank_posted_on,
              EXISTS (SELECT 1 FROM cc_manual_payments mp WHERE mp.transfer_movement_id = m.id) AS day_is_recorded
       FROM movements m ${BANK_POSTING_JOIN_SQL}
       WHERE m.account_id IS NULL AND m.from_account_id = ? AND m.to_account_id = ? AND m.flow_kind = ?
         AND m.currency = ? AND m.amount_minor = ?
         AND m.counter_currency IS ? AND m.counter_amount_minor IS ?
         AND ${BANK_POSTED_ON_SQL} >= ?
         AND ${UNCLAIMED_SQL}
       ORDER BY ${BANK_POSTED_ON_SQL}, m.id`
    )
    .all(
      receipt.paid_from_account_id,
      receipt.paid_from_account_id,
      cardAccountId,
      FLOW_KIND_PAGO_TARJETA,
      HOME_CURRENCY,
      toMinorIn(receipt.amount_clp, HOME_CURRENCY),
      isUsd ? receipt.kind : null,
      isUsd ? roundToMinorIn(receipt.amount_usd!, receipt.kind) : null,
      receipt.paid_on
    ) as { id: number; occurred_on: string; bank_posted_on: string; day_is_recorded: number }[];
  return rows
    .filter((r) => bankDateInPostingWindowOf(r.bank_posted_on, receipt.paid_on))
    .map((r) => ({ ...r, day_is_recorded: r.day_is_recorded === 1 }));
}

/**
 * Apply one parsed receipt, which stands for exactly one movement (`card_payment_receipt_claims`):
 * move the matching checking debit's `occurred_on` to the payment date;
 * with no debit on file, synthesize the payment if the bank's documents do not settle its posting
 * window yet, else write nothing and wait for the document that lists it. Matches by
 * columns, not note text, so it works on `import:cartola-partial` rows and on official cartola
 * rows alike (receipt backlogs can arrive after the cartola).
 */
export function applyPaymentReceipt(receipt: ParsedPaymentReceipt, messageId: string): ReceiptApplyResult {
  const paidFromId = receipt.paid_from_account_id;
  const target = -receipt.amount_clp;

  // The movement this receipt already stands for: a resend changes nothing.
  const claimed = claimedMovementId(messageId);
  if (claimed != null) {
    return { receipt, status: "already_dated", movement_id: claimed, detail: `movement ${claimed} is this receipt's payment` };
  }

  // Single-leg debits of the paying account the bank posted on the payment day or after it inside
  // the posting window (a post-cutoff daily row may be stored on an earlier day, its bank day as
  // posting), and the payment as a transfer to the card; none that another receipt stands for.
  const rows = db
    .prepare(
      `SELECT m.id, m.occurred_on, ${BANK_POSTED_ON_SQL} AS bank_posted_on FROM movements m ${BANK_POSTING_JOIN_SQL}
       WHERE m.account_id = ? AND m.from_account_id IS NULL AND m.to_account_id IS NULL
         AND ${movementNotHistoryGapSql("m")}
         AND m.currency = 'clp' AND ROUND(${minorAmountSql("m.amount_minor", "m.currency")}) = ROUND(?)
         AND ${BANK_POSTED_ON_SQL} >= ?
         AND ${UNCLAIMED_SQL}
       ORDER BY ${BANK_POSTED_ON_SQL}`
    )
    .all(paidFromId, paidFromId, target, receipt.paid_on) as (CandidateRow & { bank_posted_on: string })[];
  const debits = rows.filter((r) => bankDateInPostingWindowOf(r.bank_posted_on, receipt.paid_on));
  const transfers = paymentTransfersOnFile(receipt);
  const inWindow = [...debits.map((r) => ({ ...r, day_is_recorded: false })), ...transfers];
  if (inWindow.length === 0) {
    const settledThrough = bankDocumentsSettledThrough(paidFromId);
    const lastPostingDay = lastPostingDayOf(receipt.paid_on);
    // A payment dated inside a history gap: no document on file answers for its day and none will
    // list it until the missing cartola arrives, so it is written from the receipt as the gap's
    // own movement, which takes it off the gap's balancing entry (`bankHistoryGaps.ts`).
    const gap = openBankHistoryGapOn(paidFromId, receipt.paid_on);
    if (gap == null && settledThrough != null && lastPostingDay <= settledThrough) {
      return {
        receipt,
        status: "waiting_for_bank_document",
        movement_id: null,
        detail: `no debit on file, and the account's bank documents settle the days through ${settledThrough}, past the last day it can have posted on (${lastPostingDay}): waiting for the one that lists it`,
      };
    }
    const s =
      gap == null
        ? synthesizeTransferFromReceipt(receipt, messageId)
        : db.transaction(() => {
            const written = synthesizeTransferFromReceipt(receipt, messageId);
            settleBankHistoryGaps(paidFromId, `receipt:${messageId}`);
            return written;
          })();
    return {
      receipt,
      status: "synthesized",
      movement_id: s.movement_id,
      detail:
        `movement ${s.movement_id}: transfer synthesized from the receipt (${receipt.amount_clp} clp → account ${s.card_account_id}); ` +
        (s.card_line === "statement_missing" ? "no card line: its statement is missing and a later one is on file" : `card line ${s.card_line}`) +
        (gap == null ? "" : `; inside the history gap ${gap.from_day} to ${gap.to_day}, counted in its net`),
    };
  }
  if (inWindow.length > 1) {
    return {
      receipt,
      status: "ambiguous",
      movement_id: null,
      detail: `${inWindow.length} same-amount debits or card payments in the window that no receipt stands for yet: not taking any`,
    };
  }

  const match = inWindow[0]!;
  if (match.day_is_recorded || match.occurred_on === receipt.paid_on) {
    claimMovement(messageId, match.id);
    return {
      receipt,
      status: "already_dated",
      movement_id: match.id,
      detail: match.day_is_recorded
        ? `movement ${match.id}: the payment is on file as a transfer entered by hand for ${match.occurred_on} (the bank posted it on ${match.bank_posted_on})`
        : `movement ${match.id} already dated ${receipt.paid_on}`,
    };
  }
  db.transaction(() => {
    redateMovementKeepingBankDay({
      movementId: match.id,
      accountId: paidFromId,
      occurredOn: receipt.paid_on,
      bankPostedOn: match.bank_posted_on,
    });
    claimMovement(messageId, match.id);
  })();
  return {
    receipt,
    status: "redated",
    movement_id: match.id,
    detail: `movement ${match.id}: ${match.occurred_on} → ${receipt.paid_on}`,
  };
}

/**
 * Apply one ingested `card.payment_receipt` (`messageId` = its source ref, the receipt mail's
 * identity, which keys the synthesized payment so a resend never writes a second one).
 */
export function applyCardPaymentReceipt(
  payload: CardPaymentReceiptPayload,
  messageId: string
): CardPaymentReceiptApplyDetails {
  // The card routing and the planted card line are Santander's.
  if (payload.issuer !== "santander") throw new Error(`No payment-receipt handling for issuer "${payload.issuer}"`);
  const paidFrom = declaredBankAccountId(payload.issuer, payload.account_number);
  if (paidFrom == null) {
    throw new IngestRefusal(
      "undeclared_account",
      `The receipt was paid from ${payload.issuer} account ·${payload.account_number.slice(-4)}, which no account declares: import its statement first`
    );
  }
  const applied = applyPaymentReceipt(
    {
      paid_from_account_id: paidFrom,
      kind: pesosOrDollars(payload.debt_currency, "card.payment_receipt"),
      paid_on: payload.paid_on,
      amount_clp: payload.amount_clp,
      amount_usd: payload.amount_usd,
      card_last4: payload.card_last4,
    },
    messageId
  );
  return { status: applied.status, movement_id: applied.movement_id, detail: applied.detail };
}
