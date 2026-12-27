/**
 * Writes `card_statement_gaps` from the statements on file (`cardStatementGaps.ts` says what a gap is). Runs in every
 * card-line write, before the balances and today's stamp are worked out, and for every card at boot.
 */
import { monthEndUtcYmd } from "nw-tracker-contracts";
import { normalizeTransactionDateIso } from "../ccInstallmentPayBy.js";
import { db } from "../db.js";
import { cardHasBillingLedger } from "./billingLedger.js";
import { cardBillingCurrency } from "./cardCurrencies.js";
import { cardStatementGapsOf, type CardStatementGap, type GapStatement } from "./cardStatementGaps.js";
import { billingMonthForCcStatement } from "./statementMonth.js";

type StatementRow = {
  currency: string;
  statement_date: string;
  period_from: string | null;
  period_to: string | null;
  previous: number | null;
  previous_paid: number | null;
  billed: number | null;
  debt: number | null;
};

/** The card's statements (never a listing's bucket). Amounts are only compared with zero, so they stay in coins. */
function gapStatements(accountId: number, frame: string): GapStatement[] {
  const rows = db
    .prepare(
      `SELECT currency, statement_date, period_from, period_to, saldo_anterior_minor AS previous, monto_pagado_anterior_minor AS previous_paid,
              monto_facturado_minor AS billed, deuda_total_minor AS debt
       FROM cc_statements WHERE account_id = ? AND source_kind NOT LIKE 'listing%'`
    )
    .all(accountId) as StatementRow[];
  return rows.map((r) => {
    const billing_month = billingMonthForCcStatement(r);
    if (billing_month == null) throw new Error(`card account ${accountId}: the statement closed ${r.statement_date} has no billing month`);
    const [from, to] = [normalizeTransactionDateIso(r.period_from), normalizeTransactionDateIso(r.period_to)];
    return {
      currency: r.currency,
      billing_month,
      period: from != null && to != null && from <= to ? { from, to } : null,
      // The statement in the billing frame closes with what it bills, any other with its whole debt.
      closing: r.currency === frame ? (r.billed ?? r.debt) : (r.debt ?? r.billed),
      previous: r.previous,
      previous_paid: r.previous_paid,
    };
  });
}

/**
 * When the card's debt is known again after a gap. A card valued from its statements: at the month-end point of the
 * bill after the gap, the first figure worked out from that bill alone. A card whose month-end values were written
 * apart from its statements (`cardHasBillingLedger`) is known all along where each missing month has one.
 */
function knownFromReader(accountId: number): (gap: Omit<CardStatementGap, "known_from">, nextMonth: string) => string {
  const valued = cardHasBillingLedger(accountId)
    ? null
    : new Set(db.prepare(`SELECT DISTINCT substr(as_of_date, 1, 7) FROM valuations WHERE account_id = ?`).pluck().all(accountId) as string[]);
  return (gap, nextMonth) => {
    if (valued?.has(gap.first_missing_month) && valued.has(gap.last_missing_month)) return gap.from_day;
    return monthEndUtcYmd(nextMonth);
  };
}

function wantedGaps(accountId: number): CardStatementGap[] {
  const frame = cardBillingCurrency(accountId);
  const statements = gapStatements(accountId, frame);
  const knownFrom = knownFromReader(accountId);
  return [...new Set(statements.map((s) => s.currency))].flatMap((currency) =>
    cardStatementGapsOf(statements.filter((s) => s.currency === currency), frame, {
      otherCurrencyMonths: new Set(statements.filter((s) => s.currency !== currency).map((s) => s.billing_month)),
      knownFrom,
    })
  );
}

const COLUMNS = ["currency", "from_day", "to_day", "first_missing_month", "last_missing_month", "known_from"] as const;
const rowKey = (g: CardStatementGap): string => COLUMNS.map((c) => g[c]).join("|");

/** Brings the card's gaps to what its statements state; true when any changed. A gap that stands is not rewritten. */
export function settleCardStatementGaps(accountId: number): boolean {
  const wanted = new Map(wantedGaps(accountId).map((g) => [rowKey(g), g]));
  const stored = db.prepare(`SELECT ${COLUMNS.join(", ")} FROM card_statement_gaps WHERE account_id = ?`).all(accountId) as CardStatementGap[];
  let changed = false;
  for (const g of stored) {
    if (wanted.delete(rowKey(g))) continue;
    db.prepare(`DELETE FROM card_statement_gaps WHERE account_id = ? AND currency = ? AND from_day = ?`).run(accountId, g.currency, g.from_day);
    changed = true;
  }
  for (const g of wanted.values()) {
    db.prepare(`INSERT INTO card_statement_gaps (account_id, ${COLUMNS.join(", ")}) VALUES (?, ${COLUMNS.map(() => "?").join(", ")})`).run(accountId, ...COLUMNS.map((c) => g[c]));
    changed = true;
  }
  return changed;
}
