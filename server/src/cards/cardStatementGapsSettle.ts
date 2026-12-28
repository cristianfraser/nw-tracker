/**
 * Writes `card_statement_gaps` from the statements on file (`cardStatementGaps.ts` says what a gap is). Runs in every
 * card-line write, before the balances and today's stamp are worked out, and for every card at boot.
 */
import { monthEndUtcYmd } from "nw-tracker-contracts";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { normalizeTransactionDateIso } from "../ccInstallmentPayBy.js";
import { db } from "../db.js";
import { cardHasBillingLedger } from "./billingLedger.js";
import { cardBillingCurrency } from "./cardCurrencies.js";
import { cardStatementGapsOf, type CardStatementGap, type GapContext, type GapStatement } from "./cardStatementGaps.js";
import { billingMonthForCcStatement } from "./statementMonth.js";

type StatementRow = {
  /** The bank's site JSON: it states no previous balance and no whole debt, and those are stored as zero. */
  json: number;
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
      `SELECT currency, source_kind = 'statement_json' AS json, statement_date, period_from, period_to, saldo_anterior_minor AS previous, monto_pagado_anterior_minor AS previous_paid,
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
      closing: r.currency === frame ? (r.billed ?? r.debt) : r.json ? r.billed : (r.debt ?? r.billed),
      previous: r.json ? null : r.previous,
      previous_paid: r.previous_paid,
    };
  });
}

/**
 * When the card's debt is known again after a gap: from the first day of the statement after it. A card whose month-end
 * values were written apart from its statements (no `cardHasBillingLedger`) has only those values: it is known all along
 * where every missing month has one, else from the first one after the gap.
 */
function knownFromReader(accountId: number): GapContext["knownFrom"] {
  if (cardHasBillingLedger(accountId)) return (gap) => addDaysIso(gap.to_day, 1);
  const valued = db.prepare(`SELECT as_of_date FROM valuations WHERE account_id = ? ORDER BY as_of_date`).pluck().all(accountId) as string[];
  const months = new Set(valued.map((d) => d.slice(0, 7)));
  return (gap, missing) => (missing.every((m) => months.has(m)) ? gap.from_day : (valued.find((d) => d > gap.to_day) ?? monthEndUtcYmd(gap.next_month)));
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

const COLUMNS = ["currency", "from_day", "to_day", "first_missing_month", "last_missing_month", "next_month", "known_from"] as const;
const rowKey = (g: CardStatementGap): string => COLUMNS.map((c) => g[c]).join("|");

/** A month end's point is the billing detail's own, written again by every write. */
function dropCardPointOn(accountId: number, day: string): void {
  if (day === monthEndUtcYmd(day.slice(0, 7))) return;
  for (const table of ["valuations", "cc_owed_anchors"]) db.prepare(`DELETE FROM ${table} WHERE account_id = ? AND as_of_date = ?`).run(accountId, day);
}

/** Brings the card's gaps to what its statements state; true when any changed. A gap that stands is not rewritten. */
export function settleCardStatementGaps(accountId: number): boolean {
  const wanted = new Map(wantedGaps(accountId).map((g) => [rowKey(g), g]));
  const stored = db.prepare(`SELECT ${COLUMNS.join(", ")} FROM card_statement_gaps WHERE account_id = ?`).all(accountId) as CardStatementGap[];
  let changed = false;
  for (const g of stored) {
    if (wanted.delete(rowKey(g))) continue;
    db.prepare(`DELETE FROM card_statement_gaps WHERE account_id = ? AND currency = ? AND from_day = ?`).run(accountId, g.currency, g.from_day);
    // The point its first known day was given (`restateAnchorsAfterGaps`) stood on the gap.
    if (g.known_from > g.from_day && cardHasBillingLedger(accountId)) dropCardPointOn(accountId, g.known_from);
    changed = true;
  }
  for (const g of wanted.values()) {
    db.prepare(`INSERT INTO card_statement_gaps (account_id, ${COLUMNS.join(", ")}) VALUES (?, ${COLUMNS.map(() => "?").join(", ")})`).run(accountId, ...COLUMNS.map((c) => g[c]));
    changed = true;
  }
  return changed;
}
