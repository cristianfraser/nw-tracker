/**
 * Header payments, one reader for every stream of a card (docs/history/card-statement-streams-plan.md §F).
 *
 * A statement prints the previous facturación's payment in its header («monto pagado período
 * anterior», `cc_statements.monto_pagado_anterior`), with its date when one body line carries it
 * (`monto_pagado_anterior_date`, migration 166). An undated header is invisible to the readers of
 * dated payments (the owed walk, the cuota retirement, the payment-mirror evidence); its payment
 * reaches them through the dated legs written for it (`cc_header_payment_legs`, migrations 213 and
 * 218: a bank debit's day, else the previous pay-by). A leg stands in for a line the document did not
 * give: once a payment line of the same statement states that payment (the statement read again by a
 * parser that prints it), the line is the payment and the leg only its day: the bank's, on which the
 * converted transfer left the account, up to a few days (and a month end) from the printed one. The header's own total settles
 * what days cannot: lines that add up to it state every leg, however dated or split, and lines that need the legs to reach it
 * state none (two equal payments, one of them printed). Each stream reads its own: the headers of its
 * statements and the legs in its currency, by the same rule whatever the currency.
 */
import { minorAmountSql } from "../moneySql.js";
import { db } from "../db.js";
import { roundToMinorIn } from "../displayUnits.js";
import { requireHeaderPagoIso } from "../ccPaymentLines.js";
import { sameCoin } from "../matching/money.js";
import { pairOneToOne } from "../matching/pairing.js";
import { MATCH_WINDOWS } from "../matching/windows.js";
import { normalizeTransactionDateIso } from "../ccInstallmentPayBy.js";
import { daysBetweenIso, dayWithinWindow, ddMmYyyyFromIso, parseDdMmYyToIso } from "nw-tracker-contracts";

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
   WHERE s.monto_pagado_anterior_minor IS NOT NULL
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

const stmtLegPaymentLines = db.prepare(
  `SELECT l.id, s.account_id, s.currency, s.statement_date, l.transaction_date, -${minorAmountSql("l.amount_minor", "l.currency")} AS amount
   FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id
   WHERE l.kind = 'card_payment' AND l.amount_minor < 0 AND l.installment_flag = 0 AND s.source_kind <> 'listing_open'
     AND (s.account_id, s.currency) IN (SELECT account_id, currency FROM cc_header_payment_legs)
     AND (@account_id IS NULL OR s.account_id = @account_id)
     AND (@currency IS NULL OR s.currency = @currency)
   ORDER BY l.id`
);

/**
 * The legs the payment lines of their own statement state. `on_lines`: the line of each, by line id: one line to one leg, the
 * same money, near the bank's day. `stated`: those, and every leg of a statement whose lines add up to its header (one
 * dated far from its line, or in other parts, says nothing about the line's day).
 */
function legsOnLines(
  legs: readonly HeaderPaymentLeg[],
  headers: readonly HeaderPayment[],
  params: { account_id: number | null; currency: string | null }
): { on_lines: Map<number, HeaderPaymentLeg>; stated: Set<HeaderPaymentLeg> } {
  if (legs.length === 0) return { on_lines: new Map(), stated: new Set() };
  const lines = (stmtLegPaymentLines.all(params) as {
    id: number;
    account_id: number;
    currency: string;
    statement_date: string;
    transaction_date: string | null;
    amount: number;
  }[]).flatMap((l) => {
    const iso = normalizeTransactionDateIso(l.transaction_date);
    return iso ? [{ ...l, iso }] : [];
  });
  type OfStatement = { account_id: number; currency: string; statement_date: string; amount: number };
  const statementOf = (r: OfStatement): string => `${r.account_id}|${r.currency}|${r.statement_date}`;
  const totals = (rows: readonly OfStatement[]): Map<string, number> => {
    const out = new Map<string, number>();
    for (const r of rows) out.set(statementOf(r), roundToMinorIn((out.get(statementOf(r)) ?? 0) + r.amount, r.currency));
    return out;
  };
  const printed = totals(lines);
  const inLegs = totals(legs);
  const paid = new Map(headers.map((h) => [statementOf(h), h.amount]));
  /** What the statement's header says of its lines: they are all it was paid, all but the legs, or neither. */
  const linesAre = (g: OfStatement): "all" | "rest" | null => {
    const total = paid.get(statementOf(g));
    const listed = printed.get(statementOf(g));
    if (total == null || listed == null) return null;
    if (sameCoin(listed, total, g.currency)) return "all";
    return sameCoin(listed + inLegs.get(statementOf(g))!, total, g.currency) ? "rest" : null;
  };
  const { pairs } = pairOneToOne(legs, lines, {
    strategy: "nearest_global",
    accepts: (g, l) =>
      g.account_id === l.account_id && g.currency === l.currency && g.statement_date === l.statement_date &&
      sameCoin(g.amount, l.amount, g.currency) && linesAre(g) !== "rest" && dayWithinWindow(g.paid_on, l.iso, MATCH_WINDOWS.payment_mirror),
    distance: (g, l) => Math.abs(daysBetweenIso(g.paid_on, l.iso)),
  });
  return {
    on_lines: new Map(pairs.map((p) => [p.right.id, p.left])),
    stated: new Set([...pairs.map((p) => p.left), ...legs.filter((g) => linesAre(g) === "all")]),
  };
}

/**
 * The header payments of a card's stream in `currency` (of every card and currency when both are
 * null): each statement's printed payment — a header of 0 paid nothing and is left out; a printed
 * date that is not ISO throws (`requireHeaderPagoIso`) — and the dated legs of the undated ones.
 * `dated` keeps only what a reader of dated payments sees: headers with their date, and every leg.
 * `legs` leaves out the ones the payment lines state (`legs_stated`); `legs_on_lines` has each that one line states, by its id.
 */
export function headerPaymentEvents(
  accountId: number | null,
  currency: string | null,
  opts: { dated: boolean }
): { headers: HeaderPayment[]; legs: HeaderPaymentLeg[]; legs_stated: HeaderPaymentLeg[]; legs_on_lines: Map<number, HeaderPaymentLeg> } {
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
    const amount = Math.abs(r.amt);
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
  const all = (stmtLegs.all(params) as Omit<HeaderPaymentLeg, "statement_date">[]).map((g) => ({
    ...g,
    statement_date: ddMmYyyyFromIso(g.statement_close_iso),
  }));
  const { on_lines, stated } = legsOnLines(all, headers, params);
  return {
    headers: opts.dated ? headers.filter((h) => h.paid_on != null) : headers,
    legs: all.filter((g) => !stated.has(g)),
    legs_stated: [...stated],
    legs_on_lines: on_lines,
  };
}

/**
 * The key of a payment a statement's body carries: its statement, currency and positive amount in
 * that currency's smallest coin. A payment line of a statement and that statement's header payment
 * of the same amount share it.
 */
export function statementPaymentKey(statementId: number, currency: string, amount: number): string {
  return `${statementId}|${currency}|${roundToMinorIn(Math.abs(amount), currency)}`;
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

/** A statement's ABONO total no line of it explains: what was paid between `period_from` and `close`, positive. */
export type UnlistedStatementPayment = { period_from: string; close: string; amount_minor: number };

/**
 * The card's statements in the currency that total what was paid (ABONO) and print no payment, header
 * or credit line it could be: the only trace a payment in the currency leaves on some closes.
 */
export function statementPaymentsWithNoLine(accountId: number, currency: string): UnlistedStatementPayment[] {
  const rows = db
    .prepare(
      `SELECT s.statement_date, s.period_from, -s.abono_minor AS amount_minor FROM cc_statements s
       WHERE s.account_id = ? AND s.currency = ? AND s.abono_minor < 0 AND s.period_from IS NOT NULL
         AND COALESCE(s.monto_pagado_anterior_minor, 0) = 0 AND s.source_kind IN ('statement_pdf', 'statement_json', 'statement_other')
         AND NOT EXISTS (SELECT 1 FROM cc_statement_lines l WHERE l.statement_id = s.id AND l.amount_minor < 0)`
    )
    .all(accountId, currency) as { statement_date: string; period_from: string; amount_minor: number }[];
  return rows.map((r) => {
    const close = parseDdMmYyToIso(r.statement_date);
    const period_from = parseDdMmYyToIso(r.period_from);
    if (!close || !period_from) throw new Error(`card ${accountId}: a statement's period ${r.period_from}..${r.statement_date} is no date`);
    return { period_from, close, amount_minor: r.amount_minor };
  });
}
