/**
 * The payments into a card on file and the documents that bill them, for `cardPaymentPairing.ts`: every
 * `pago_tarjeta` transfer in the currency of the debt it paid, with who announced it and the line planted
 * for it, and the payment lines and headers of the card's listings and statements.
 */
import { cardCreditedOnSql } from "../ccPaymentMirrorEvidence.js";
import { isPaymentLikeCreditMerchant, listPlantedPaymentLines, type PlantingBatchKind } from "../ccPlantedPayments.js";
import { planPrepaymentRows } from "../ccPlanPrepaymentsRead.js";
import { db } from "../db.js";
import { sameCoin } from "../matching/money.js";
import { minorAmountSql } from "../moneySql.js";
import { FLOW_KIND_PAGO_TARJETA } from "../movementFlowType.js";
import { MATCH_WINDOWS } from "../matching/windows.js";
import { parseDdMmYyToIso } from "nw-tracker-contracts";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import type { CardPaymentEvidence, CardPaymentMade } from "./cardPaymentPairing.js";
import { headerCarriedByBodyLine, headerPaymentEvents, statementPaymentKey } from "./headerPayments.js";
import { purchaseDateIsoFromLine } from "./purchases.js";

export type CardPaymentOnFile = CardPaymentMade & {
  /** Its transfer; null for a planted payment whose transfer is not written yet. */
  movement_id: number | null;
  /**
   * What announced it, when that plants its card line: a receipt, a hand entry, a planted line's own source. A receipt by its
   * claim, which it makes whether it wrote the transfer or found it on file.
   */
  source: PlantingBatchKind | null;
  /** The line planted for it that no document replaced yet. */
  planted_line_id: number | null;
  /** Nothing plants a line for it: it takes its document before a payment that has one planted. */
  settled: boolean;
};

const selPayments = db.prepare(
  // A receipt states the day also when its debit was paired first, with the day the card credited it.
  `SELECT m.id AS movement_id, COALESCE(mp.paid_on, c.paid_on, ${cardCreditedOnSql("m")}) AS paid_on, COALESCE(m.counter_currency, m.currency) AS currency,
          CASE WHEN m.counter_currency IS NULL THEN ${minorAmountSql("m.amount_minor", "m.currency")}
               ELSE ${minorAmountSql("m.counter_amount_minor", "m.counter_currency")} END AS amount,
          CASE WHEN mp.id IS NOT NULL THEN 'cc_manual_payment'
               WHEN c.message_id IS NOT NULL THEN 'cc_santander_receipt' END AS source
   FROM movements m LEFT JOIN cc_manual_payments mp ON mp.transfer_movement_id = m.id
   LEFT JOIN card_payment_receipt_claims c ON c.flow_id = m.flow_id
   WHERE m.to_account_id = ? AND m.account_id IS NULL AND m.flow_kind = ?
   ORDER BY m.id`
);

export const sameMoney = (a: Pick<CardPaymentMade, "currency" | "amount">, b: Pick<CardPaymentMade, "currency" | "amount">): boolean =>
  a.currency === b.currency && sameCoin(a.amount, b.amount, a.currency);

/**
 * The card's payments of the moneys asked for (null: every one), each planted line on the payment it was planted for. Payments of
 * one day are interchangeable: the ones with a planted line come last, since a pairing leaves the last of a day.
 */
export function cardPaymentsOnFile(accountId: number, moneys: readonly Pick<CardPaymentMade, "currency" | "amount">[] | null): CardPaymentOnFile[] {
  if (moneys?.length === 0) return [];
  const asked = (p: CardPaymentMade) => moneys == null || moneys.some((m) => sameMoney(m, p));
  const payments = (selPayments.all(accountId, FLOW_KIND_PAGO_TARJETA) as Omit<CardPaymentOnFile, "planted_line_id" | "settled">[])
    .filter(asked)
    .map((p): CardPaymentOnFile => ({ ...p, planted_line_id: null, settled: p.source == null }));
  for (const line of listPlantedPaymentLines(accountId).filter(asked)) {
    const own = payments.filter((p) => p.planted_line_id == null && p.paid_on === line.paid_on && sameMoney(p, line));
    const p = own.find((o) => o.source === line.source) ?? own.find((o) => o.source == null);
    if (p) Object.assign(p, { source: line.source, planted_line_id: line.line_id, settled: false });
    else payments.push({ currency: line.currency, amount: line.amount, paid_on: line.paid_on, movement_id: null, source: line.source, planted_line_id: line.line_id, settled: false });
  }
  return payments.sort((a, b) => a.paid_on.localeCompare(b.paid_on) || Number(a.planted_line_id != null) - Number(b.planted_line_id != null) || (a.source ?? "").localeCompare(b.source ?? ""));
}

const selPaymentLines = db.prepare(
  `SELECT l.id, l.statement_id, l.currency, ${minorAmountSql("l.amount_minor", "l.currency")} AS amount, l.merchant, l.transaction_date, l.posting_date, s.source_kind
   FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id
   WHERE s.account_id = ? AND l.amount_minor < 0 AND l.installment_flag = 0
     AND NOT EXISTS (SELECT 1 FROM cc_planted_payment_lines pp WHERE pp.line_id = l.id)
   ORDER BY l.id`
);

/** Every document's payment on the card: its payment lines but the planted ones, and the headers no line of theirs carries. */
export function cardPaymentEvidence(accountId: number): CardPaymentEvidence[] {
  const prepayments = new Set(planPrepaymentRows(accountId).flatMap((r) => [r.line_id, r.credit_line_id]));
  const lines = selPaymentLines.all(accountId) as {
    id: number; statement_id: number; currency: string; amount: number; merchant: string | null; transaction_date: string | null; posting_date: string | null; source_kind: string;
  }[];
  const listed = lines.flatMap((l): CardPaymentEvidence[] => {
      const date = purchaseDateIsoFromLine(l.transaction_date, l.posting_date);
      if (date == null || prepayments.has(l.id) || !isPaymentLikeCreditMerchant(l.merchant)) return [];
      return [{ kind: l.source_kind === "listing_open" ? "listing_line" : "statement_line", line_id: l.id, statement_id: l.statement_id, currency: l.currency, amount: -l.amount, date }];
  });
  return [...listed, ...headersNoLineCarries(cardHeaderPayments(accountId), listed)];
}

/** A payment a statement prints in its header, once its headers are on file: a line of its own body may carry it. */
export type CardHeaderPayment = Omit<CardPaymentEvidence, "kind" | "line_id">;

/**
 * The card's header payments: the dated ones, the dated legs of those that print no day, and what is left,
 * a payment of the statement's own period (from a posting window before it, the bank's day being later).
 */
export function cardHeaderPayments(accountId: number): CardHeaderPayment[] {
  const { headers, legs, legs_on_lines } = headerPaymentEvents(accountId, null, { dated: false });
  const legged = new Set([...legs, ...legs_on_lines.values()].map((g) => `${g.statement_date}|${g.currency}`));
  return [
    ...headers.flatMap((h): CardHeaderPayment[] => {
      const { statement_id, currency, amount } = h;
      if (h.paid_on != null) return [{ statement_id, currency, amount, date: h.paid_on }];
      const close = parseDdMmYyToIso(h.statement_date);
      const start = parseDdMmYyToIso(String((selPeriodFrom.get(statement_id) as { period_from: string | null }).period_from ?? ""));
      if (legged.has(`${h.statement_date}|${currency}`) || close == null || start == null) return [];
      return [{ statement_id, currency, amount, date: close, from: addDaysIso(start, -MATCH_WINDOWS.planted_payment.daysAfter) }];
    }),
    ...legs.map((g) => ({ statement_id: null, currency: g.currency, amount: g.amount, date: g.paid_on })),
  ];
}

const selPeriodFrom = db.prepare(`SELECT period_from FROM cc_statements WHERE id = ?`);

/** The header payments that are no line of their own statement (`headerCarriedByBodyLine`). */
export function headersNoLineCarries(headers: readonly CardHeaderPayment[], lines: readonly CardPaymentEvidence[]): CardPaymentEvidence[] {
  const body = new Set(lines.flatMap((l) => (l.kind === "statement_line" ? [statementPaymentKey(l.statement_id!, l.currency, l.amount)] : [])));
  return headers
    .filter((h) => h.statement_id == null || !headerCarriedByBodyLine({ ...h, statement_id: h.statement_id }, body))
    .map((h) => ({ ...h, kind: "header", line_id: null }));
}
