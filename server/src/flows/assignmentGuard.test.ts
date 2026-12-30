import { describe, expect, it } from "vitest";
import { db } from "../db.js";

/**
 * Assignments hang off flows (docs/untangle-flow-identity.md, F9 step 5): a category, «Único», note,
 * big group, piece, link, refund mark or income classification is a `flow_*` row, so adoption on
 * arrival carries it by keeping the flow. This fails when a table outside `flow_*` stores an expense
 * key, or names a movement or a card line by id without being listed here as what it is — a
 * document's own record about that row (evidence, a pairing, a booking), never a user's assignment,
 * which a re-import would strand on a deleted row.
 */
const ROW_ID_REFERENCES: Record<string, string> = {
  cc_expense_line_categories: "a line's own category override: names one line, not its purchase (cuota lines share a plan's flow)",
  card_to_card_payments: "the transfer a card-to-card facturado payment part wrote (derived from its record)",
  cc_manual_payments: "the transfer and planted line a hand-recorded card payment wrote",
  cc_planted_payment_lines: "a planted payment line's registry, until the bank's line replaces it",
  card_line_last_listed: "the last listing that showed a line of the open bucket (a listing's record, goes with the line, migration 604)",
  cc_planted_charge_lines: "a planted charge line's registry (a receipt's line), so the bank's later-day listing of it is skipped",
  cc_plan_prepayments: "the bucket lines of a plan the bank paid off at once: the prepayment and its refund credit (a document's record, follows the line through a statement)",
  cc_traspaso_deuda_links: "the two legs of one debt reclassification (derived per import)",
  bank_history_gaps: "a history gap's balancing entry (structured state of that row, migration 480)",
  bank_history_gap_movements: "the mail-written movements a history gap's net already holds",
  crypto_movement_kinds: "a coin row's kind (structured state of that row)",
  buda_wallet_movement_kinds: "a Buda peso wallet row's kind (structured state of that row, migration 410)",
  crypto_trade_details: "the exchange's record of that trade",
  f22_settlements: "the bank row a tax settlement was paid with (evidence)",
  us_f1040_settlements: "the bank row a 1040 refund or payment landed on (evidence)",
  fintual_synthetic_retiro_transfers: "the transfer a retiro mail wrote",
  grocery_branch_merchants: "the card line a branch name was learned from (provenance)",
  incoming_wire_bookings: "the transfer and fee a wire booking wrote",
  loan_payments: "the mortgage payment rows (the ledger's own movements)",
  loan_prepayment_ties: "the ledger row a confirmed prepayment became (the assignment itself is on the debit's flow, migration 509)",
  movement_bank_postings: "the day a bank document filed a movement",
  movement_dividend_details: "a dividend's breakdown from its documents",
  movement_interest_parts: "whether a savings credit is interest or the inflation adjustment (structured state of that row, migration 511)",
  condition_fix_movements: "the movements a condition-triage fix wrote, which its Undo may delete (goes with the movement)",
  movement_event_times: "a movement's timestamp from a broker mail",
  movement_mirror_merges: "the legs a mirror conversion merged (undo record)",
  movement_mirror_pair_rejections: "a refused mirror pairing",
  movement_transfer_notices: "a transfer notice paired with its bank row (rebuilt on every apply)",
  option_assignments: "the two rows one option assignment wrote together: the contract's units row and the share leg at the strike",
  foreign_account_statements: "the opening balance a foreign account's statement printed (migration 503)",
  foreign_account_statement_rows: "which movement a foreign statement's line is (migration 503)",
  foreign_card_payments: "what proved a foreign account's debit paid a card (migration 503)",
  bank_row_counterparts: "who the bank row prints the money went to or came from, read from its own description (migration 500)",
  broker_transfer_lines: "the bank line a mail's transfer was matched to, as printed; goes with the transfer",
  broker_fund_name_trades: "the trade a company name's ticker booked, so the ticker is not changed under it (structured state of that row, migration 577)",
  broker_deposit_mail_claims: "the checking line a broker's deposit mail was matched to, so the same mail sent again is known (migration 492)",
  cash_opening_balances: "the entry that stands for the money a broker cash account held before its first document (structured state of that row, migration 490)",
  position_opening_evidence: "the dividend or sale that shows a position was held before its first document (rebuilt on every settle)",
  position_opening_holdings: "the units row that stands for the shares held before the first document (structured state of that row, migration 486)",
  payroll_work_earnings: "the deposit that paid a payslip (a payslip is not a flow yet, F20)",
  payslip_advances: "the deposit that paid an advance",
  pending_arrivals: "the transfer that landed money a broker mail promised",
  pension_contribution_periods: "the payroll month a contribution paid",
  pension_opening_movements: "the cuotas a pension account held before its first certificate, derived again when an earlier one comes (structured state of that row, migration 513)",
  unemployment_fund_provisional_fees: "a commission row booked from the stated balance, until the cartola states it (structured state of that row, migration 469)",
  unemployment_fund_statement_movements: "a row written from the fund's mailed statements, derived again on every send (structured state of that row, migrations 502 and 601)",
  term_deposit_movements: "the rows a term deposit's receipts and certificates derive (structured state of those rows, migration 472)",
  term_deposit_differences: "the row a renewal's difference was taken off, which an undo gives it back to (structured state of the transfer, migration 588)",
  santander_synthetic_cc_payment_transfers: "the transfer a payment receipt wrote",
  transfer_notice_movements: "the movement a transfer mail wrote",
  pension_manager_transfer_matches: "the two sides of a pension transfer the matcher made, to judge it again (structured state of that row, migration 550)",
  pension_arrival_openings: "an opening balance that is an arrival from an earlier manager, to judge it again (structured state of that row, migration 565)",
  pension_account_stays: "the change of manager that began a stay of a pension account's whole life (structured state of that row, migration 611)",
  fund_sales: "the row that takes a sale's cuotas out of its goal on the day it was sold (structured state of that row, migration 618)",
  fund_sale_payments: "the rows that paid a fund sale into the bank (structured state of those rows, migration 618)",
  automatic_mirror_rules: "the rule that paired an automatic transfer (structured state of that row, migration 525)",
  movement_mirror_merge_links: "the deposit link a converted pair replaced, for its undo (structured state of that row, migration 525)",
};

const KEY_COLUMN = /purchase_key$/;
const ROW_ID_COLUMN = /^(movement_id|statement_line_id|line_id)$|_movement_id$|_line_id$/;

function columnsByTable(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const rows = db
    .prepare(
      `SELECT m.name AS t, p.name AS c FROM sqlite_master m, pragma_table_info(m.name) p
       WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%' ORDER BY m.name`
    )
    .all() as { t: string; c: string }[];
  for (const r of rows) out.set(r.t, [...(out.get(r.t) ?? []), r.c]);
  return out;
}

describe("assignments live on flows", () => {
  it("no table outside flow_* stores an expense key", () => {
    const hits = [...columnsByTable()]
      .filter(([t, cols]) => !t.startsWith("flow_") && cols.some((c) => KEY_COLUMN.test(c)))
      .map(([t]) => t);
    expect(hits).toEqual([]);
  });

  it("every table naming a movement or a card line by id is a document's record, listed with why", () => {
    const hits = [...columnsByTable()]
      .filter(([t, cols]) => !t.startsWith("flow_") && cols.some((c) => ROW_ID_COLUMN.test(c)))
      .map(([t]) => t);
    expect(hits.filter((t) => !(t in ROW_ID_REFERENCES))).toEqual([]);
    // An entry whose table no longer names a row goes (the list only shrinks).
    expect(Object.keys(ROW_ID_REFERENCES).filter((t) => !hits.includes(t))).toEqual([]);
  });
});
