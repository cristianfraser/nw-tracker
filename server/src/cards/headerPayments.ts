/**
 * Header payments, one reader for every stream of a card (docs/card-statement-streams-plan.md §F).
 *
 * A statement prints the previous facturación's payment in its header («monto pagado período
 * anterior», `cc_statements.monto_pagado_anterior`), with its date when one body line carries it
 * (`monto_pagado_anterior_date`, migration 166). An undated header is invisible to the readers of
 * dated payments (the owed walk, the cuota retirement, the payment-mirror evidence); its payment
 * reaches them through the dated legs written for it (`cc_header_payment_legs`, migrations 213 and
 * 218: a bank debit's day, else the previous pay-by). Each stream reads its own: the headers of its
 * statements and the legs in its currency, by the same rule whatever the currency.
 */
import { minorAmountSql } from "../moneySql.js";
import { db } from "../db.js";
import { currencyMinorDigits, roundToCurrency } from "../displayUnits.js";
import { requireHeaderPagoIso } from "../ccPaymentLines.js";
import { ddMmYyyyFromIso } from "nw-tracker-contracts";

/** A statement header's payment, positive, in its statement's currency. */
export type HeaderPayment = {
  statement_id: number;
  source_pdf: string;
  account_id: number;
  statement_date: string;
  currency: string;
  /** |monto_pagado_anterior| to the currency's coin; never 0 (a header of 0 paid nothing). */
  amount: number;
  /** The printed payment date (ISO), or null when the header prints none. */
  paid_on: string | null;
};

/** A dated leg of an undated header payment, positive, in its own currency. */
export type HeaderPaymentLeg = {
  leg_id: number;
  account_id: number;
  /** The close (ISO) of the statement whose header it dates. */
  statement_close_iso: string;
  /** That close as a `statement_date` (dd/mm/yyyy). */
  statement_date: string;
  currency: string;
  amount: number;
  paid_on: string;
};

const stmtHeaders = db.prepare(
  `SELECT s.id AS statement_id, s.source_pdf, s.account_id, s.statement_date, s.currency,
          ${minorAmountSql("s.monto_pagado_anterior_minor", "s.currency")} AS amt, s.monto_pagado_anterior_date AS pago_iso
   FROM cc_statements s
   WHERE ${minorAmountSql("s.monto_pagado_anterior_minor", "s.currency")} IS NOT NULL
     AND (@account_id IS NULL OR s.account_id = @account_id)
     AND (@currency IS NULL OR s.currency = @currency)
   ORDER BY s.id`
);

const stmtLegs = db.prepare(
  `SELECT id AS leg_id, account_id, statement_close_iso, currency, paid_on, ${minorAmountSql("amount_minor", "currency")} AS amount
   FROM cc_header_payment_legs
   WHERE (@account_id IS NULL OR account_id = @account_id)
     AND (@currency IS NULL OR currency = @currency)
   ORDER BY id`
);

/**
 * The header payments of a card's stream in `currency` (of every card and currency when both are
 * null): each statement's printed payment — a header of 0 paid nothing and is left out; a printed
 * date that is not ISO throws (`requireHeaderPagoIso`) — and the dated legs of the undated ones.
 * `dated` keeps only what a reader of dated payments sees: headers with their date, and every leg.
 */
export function headerPaymentEvents(
  accountId: number | null,
  currency: string | null,
  opts: { dated: boolean }
): { headers: HeaderPayment[]; legs: HeaderPaymentLeg[] } {
  const params = { account_id: accountId, currency };
  const headers: HeaderPayment[] = [];
  for (const r of stmtHeaders.all(params) as {
    statement_id: number;
    source_pdf: string;
    account_id: number;
    statement_date: string;
    currency: string;
    amt: number;
    pago_iso: string | null;
  }[]) {
    if (opts.dated && r.pago_iso == null) continue;
    const amount = roundToCurrency(Math.abs(r.amt), r.currency);
    if (!Number.isFinite(amount) || amount === 0) continue;
    headers.push({
      statement_id: r.statement_id,
      source_pdf: r.source_pdf,
      account_id: r.account_id,
      statement_date: r.statement_date,
      currency: r.currency,
      amount,
      paid_on: r.pago_iso == null ? null : requireHeaderPagoIso(r.statement_date, r.pago_iso),
    });
  }
  const legs = (stmtLegs.all(params) as Omit<HeaderPaymentLeg, "statement_date">[]).map((g) => ({
    ...g,
    statement_date: ddMmYyyyFromIso(g.statement_close_iso),
  }));
  return { headers, legs };
}

/**
 * The key of a payment a statement's body carries: its statement, currency and positive amount in
 * that currency's smallest coin. A payment line of a statement and that statement's header payment
 * of the same amount share it.
 */
export function statementPaymentKey(statementId: number, currency: string, amount: number): string {
  const scale = 10 ** currencyMinorDigits(currency);
  return `${statementId}|${currency}|${Math.round(Math.abs(amount) * scale)}`;
}

/**
 * Whether a header payment is one a body line of its own statement carries (`bodyPayments`: the
 * {@link statementPaymentKey} of every payment line, its amount whatever its sign): then it is not a
 * second payment, whatever date each prints (a legacy statement printing the payment as a line
 * and in its header; a secondary statement whose header repeats its ABONO DE DIVISAS line). One
 * rule for every reader of header payments beside lines: the owed walk's line stream, the
 * payment-mirror evidence and the cuota retirement.
 */
export function headerCarriedByBodyLine(h: Pick<HeaderPayment, "statement_id" | "currency" | "amount">, bodyPayments: ReadonlySet<string>): boolean {
  return bodyPayments.has(statementPaymentKey(h.statement_id, h.currency, h.amount));
}
