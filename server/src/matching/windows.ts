/**
 * The match windows: one row per relation between two records that one matcher pairs, with how far
 * apart in time the two may be and how their money must agree. A matcher imports its row from here
 * instead of carrying its own day literal, so every window that decides a pairing reads in one place.
 *
 * Convention: a window is read from the ANCHOR record (the one the matcher walks, named per row) to
 * the CANDIDATE record — `daysBefore` days the candidate may precede the anchor, `daysAfter` days it
 * may follow it, both inclusive. A symmetric window has the same number on both sides. `unit` is
 * `"days"` unless the row is counted in calendar months.
 *
 * Nothing here is a heuristic of its own: each number is what its matcher used before the table
 * existed (`tests` pin the table against the rows' former literals).
 */

export type AmountRule =
  /** Same pesos / dollars to the unit the matcher compares at. */
  | "exact"
  /** Same pesos, with a tolerance in percent (`toleranceFraction`). */
  | "tolerance"
  /** Cross-currency: an implied rate inside a sanity band instead of equality. */
  | "fx_band"
  /** Sums of several records equal the figure (one record is paid by several). */
  | "sum"
  /** The relation does not look at money. */
  | "none";

export type MatchWindow = {
  /** What the matcher walks (the anchor) and what it looks for (the candidate), in words. */
  anchor: string;
  candidate: string;
  daysBefore: number;
  daysAfter: number;
  unit: "days" | "business_days" | "months";
  amount: AmountRule;
  /** For `amount: "tolerance"`: the largest relative difference that still agrees. */
  toleranceFraction?: number;
  note?: string;
};

const sym = (days: number) => ({ daysBefore: days, daysAfter: days });

export const MATCH_WINDOWS = {
  // ── card line evidence (one statement or listing replaces another's line) ──────────────────────
  statement_bucket_line: {
    anchor: "web-paste bucket line",
    candidate: "statement line",
    ...sym(1),
    unit: "days",
    amount: "exact",
    note: "merchant also has to match; the bucket line may be dated a day off the statement's",
  },
  feed_mirror: {
    anchor: "card feed row",
    candidate: "bucket line the feed no longer lists",
    ...sym(4),
    unit: "days",
    amount: "exact",
  },
  planted_payment: {
    anchor: "planted payment line",
    candidate: "the bank's own payment line",
    daysBefore: 0,
    daysAfter: 5,
    unit: "days",
    amount: "exact",
  },
  planted_charge: {
    anchor: "planted charge line (a grocery receipt's)",
    candidate: "the bank's listing of the same purchase",
    daysBefore: 0,
    daysAfter: 3,
    unit: "days",
    amount: "exact",
    note: "merchant also has to match; the bank may list the purchase on a later posting day (a Saturday boleta listed on Monday)",
  },
  recurring_pending: {
    anchor: "pending listing under the entry's first name",
    candidate: "posted line under another of its names",
    daysBefore: 0,
    daysAfter: 7,
    unit: "days",
    amount: "tolerance",
    note: "the posted pesos must fit the entry (UF of the posted day)",
  },
  manual_statement_plan: {
    anchor: "hand-entered installment plan",
    candidate: "statement line of the same purchase",
    ...sym(2),
    unit: "days",
    amount: "exact",
    note: "merchant, contract amount and cuota count have to agree as well",
  },

  // ── card payments and financing ────────────────────────────────────────────────────────────────
  payment_mirror: {
    anchor: "checking debit",
    candidate: "card payment evidence",
    ...sym(4),
    unit: "days",
    amount: "exact",
    note: "a divisas debit pairs against dollar evidence inside an implied-rate band instead (`fx_band`)",
  },
  financing_payment: {
    anchor: "installment purchases paid on one day",
    candidate: "payment line on the paid card",
    daysBefore: 3,
    daysAfter: 5,
    unit: "days",
    amount: "sum",
  },
  financing_pay_by_grace: {
    anchor: "closed facturado's pay-by",
    candidate: "installment purchases that financed it",
    daysBefore: 0,
    daysAfter: 10,
    unit: "days",
    amount: "sum",
    note: "purchases must also be dated after the facturado's close",
  },

  // ── own-account transfers and deposits ─────────────────────────────────────────────────────────
  internal_transfer_legs: {
    anchor: "deposit",
    candidate: "redemption of another account",
    ...sym(7),
    unit: "days",
    amount: "exact",
    note: "settlement/booking lag between the two legs of an internal net-worth transfer",
  },
  pension_manager_transfer: {
    anchor: "departure from a pension fund manager",
    candidate: "arrival at another manager",
    daysBefore: 0,
    daysAfter: 30,
    unit: "days",
    amount: "tolerance",
    toleranceFraction: 0.05,
    note: "a change of manager settles in about a week; the tolerance is what the market may move meanwhile, for a departure the new manager's certificate states",
  },
  mirror_pair: {
    anchor: "outflow",
    candidate: "inflow of another account",
    ...sym(5),
    unit: "days",
    amount: "exact",
  },
  mirror_month_precision_boundary: {
    anchor: "month-precision leg",
    candidate: "real-day leg across the month boundary",
    ...sym(7),
    unit: "days",
    amount: "exact",
  },
  deposit_outflow: {
    anchor: "deposit",
    candidate: "checking outflow",
    ...sym(3),
    unit: "days",
    amount: "exact",
  },
  exchange_event_row: {
    anchor: "event of a crypto exchange's history with no id of its own",
    candidate: "row on file that no event of its own day took",
    ...sym(3),
    unit: "days",
    amount: "exact",
    note: "never pairs them: a row this near makes the event a person's to settle; a coin row may also hold the network fee",
  },
  net_worth_capital_return: {
    anchor: "withdrawal",
    candidate: "returning credit",
    daysBefore: 0,
    daysAfter: 14,
    unit: "days",
    amount: "exact",
  },
  person_capital_return: {
    anchor: "withdrawal",
    candidate: "bank credit a person may say is its money",
    daysBefore: 0,
    daysAfter: 31,
    unit: "days",
    amount: "exact",
    note: "only offered: a person's answer allows the slow wire the automatic window leaves out",
  },
  person_cash_deposit_search: {
    anchor: "month of a withdrawal taken in cash",
    candidate: "month of a cash deposit a person may say is part of it",
    daysBefore: 1,
    daysAfter: 12,
    unit: "months",
    amount: "none",
    note: "only when the person asks for more than `person_capital_return` lists; the month before, for a book that dates the withdrawal late",
  },
  afp_retiro_return: {
    anchor: "AFP retiro ledger row",
    candidate: "checking credit",
    ...sym(31),
    unit: "days",
    amount: "exact",
  },
  splittable_internal_transfer: {
    anchor: "deposit",
    candidate: "checking outflow split across deposits",
    ...sym(8),
    unit: "days",
    amount: "exact",
  },
  dap_abono: {
    anchor: "DAP deposit",
    candidate: "abono",
    daysBefore: 0,
    daysAfter: 365,
    unit: "days",
    amount: "exact",
  },
  manual_deposit_assertion: {
    anchor: "manually marked deposits outflow",
    candidate: "deposit",
    ...sym(14),
    unit: "days",
    amount: "exact",
    note: "the user's assertion that a deposit exists widens the automatic window",
  },
  transfer_notice: {
    anchor: "mail's day",
    candidate: "bank row",
    daysBefore: 0,
    daysAfter: 6,
    unit: "days",
    amount: "exact",
  },
  transfer_notice_movement_max_age: {
    anchor: "today",
    candidate: "mail-written movement still waiting for its bank row",
    daysBefore: 3,
    daysAfter: 0,
    unit: "days",
    amount: "none",
  },
  withdrawal_request_payment: {
    anchor: "peso withdrawal request's expected day",
    candidate: "paid retiro",
    daysBefore: 0,
    daysAfter: 7,
    unit: "days",
    amount: "exact",
    note: "a payment may also come before that day, from the day of the request; Fintual states the day it will pay and pays on it, so a week is a holiday stretch, as a dollar request's; within 2 % when the mail says the amount may vary",
  },
  incoming_wire_notices: {
    anchor: "notice",
    candidate: "notice of the same wire",
    ...sym(2),
    unit: "days",
    amount: "exact",
  },
  incoming_wire_request: {
    anchor: "withdrawal request's pay day",
    candidate: "wire into the destination account",
    daysBefore: 0,
    daysAfter: 7,
    unit: "days",
    amount: "exact",
  },
  incoming_wire_overdue: {
    anchor: "withdrawal request's pay day",
    candidate: "no wire yet",
    daysBefore: 0,
    daysAfter: 3,
    unit: "days",
    amount: "none",
  },
  incoming_wire_existing_transfer: {
    anchor: "wire's value date",
    candidate: "hand-entered transfer",
    ...sym(5),
    unit: "days",
    amount: "exact",
  },

  broker_settlement: {
    anchor: "broker document's day",
    candidate: "ledger or bank row",
    ...sym(5),
    unit: "days",
    amount: "exact",
    note: "a mail carries the payment day, the certificado the accrual or settlement day, a wire the bank's posting day; a wire never posts before it is paid, so a retiro reads daysAfter only",
  },

  // ── mortgage ───────────────────────────────────────────────────────────────────────────────────
  mortgage_cuota_overdue: {
    anchor: "ledger cuota's payment day (or a card line's day)",
    candidate: "no counterpart yet",
    daysBefore: 0,
    daysAfter: 5,
    unit: "business_days",
    amount: "none",
    note: "the nightly check fails when a cuota has no card line, or a charge no cuota, this long",
  },
  mortgage_cuota_check_window: {
    anchor: "today",
    candidate: "cuota or card line still judged by the nightly check",
    daysBefore: 45,
    daysAfter: 0,
    unit: "days",
    amount: "none",
    note: "older unpaired rows are history, from before the card was charged",
  },
  mortgage_cuota_stored_link: {
    anchor: "sheet row's day",
    candidate: "card purchase",
    ...sym(14),
    unit: "days",
    amount: "exact",
    note: "the stored deposit link keeps this wider window until the flow model decides (F9 step 3)",
  },
  lender_receipt_charge: {
    anchor: "lender receipt's payment day",
    candidate: "card charge or account debit that paid it",
    daysBefore: 1,
    daysAfter: 5,
    unit: "days",
    amount: "exact",
    note: "a statement can print the charge a day before the lender dates it; the text or a tie has to name the lender as well",
  },
  loan_capital_debit: {
    anchor: "ledger down payment's or prepayment's day",
    candidate: "bank debit",
    ...sym(5),
    unit: "business_days",
    amount: "sum",
    note: "one or several debits add up to it and their bank fee, which is stated on the link",
  },
  loan_prepayment_simulation: {
    anchor: "day the lender calculated the simulation for",
    candidate: "bank debit",
    daysBefore: 3,
    daysAfter: 10,
    unit: "business_days",
    amount: "tolerance",
    toleranceFraction: 0.02,
    note: "a simulation is often paid on another day at other figures: it only ever suggests",
  },

  // ── receipts, orders and recurring payments ────────────────────────────────────────────────────
  receipt: {
    anchor: "receipt's payment day",
    candidate: "card/expense line",
    daysBefore: 1,
    daysAfter: 5,
    unit: "days",
    amount: "tolerance",
    toleranceFraction: 0.04,
    note: "the tolerance applies to a receipt in pesos paid with dollars (and an App Store receipt priced in another currency)",
  },
  subscription_cadence: {
    anchor: "billing cycle date",
    candidate: "charge",
    ...sym(3),
    unit: "days",
    amount: "tolerance",
    toleranceFraction: 0.03,
  },
  subscription_cycle_horizon: {
    anchor: "subscription receipt or notice",
    candidate: "cycle-priced charge",
    ...sym(500),
    unit: "days",
    amount: "none",
    note: "how far from a subscription receipt a charge still counts as one of its cycles",
  },
  recurring_lookback: {
    anchor: "recurring entry's declaration",
    candidate: "earlier occurrence settled for its placeholder",
    daysBefore: 400,
    daysAfter: 0,
    unit: "days",
    amount: "none",
  },
  recurring_uf_line: {
    anchor: "line's day",
    candidate: "UF value that may price it",
    daysBefore: 0,
    daysAfter: 5,
    unit: "days",
    amount: "tolerance",
    note: "a listing is priced at its posting day, up to five days after",
  },
  utility_bill_charge: {
    anchor: "bill's due day",
    candidate: "charge that paid it",
    daysBefore: 0,
    daysAfter: 20,
    unit: "days",
    amount: "exact",
    note: "starts at the bill's issue day",
  },
  hoa_bill_charge: {
    anchor: "statement's issue day",
    candidate: "transfer that paid it",
    daysBefore: 0,
    daysAfter: 35,
    unit: "days",
    amount: "exact",
  },
  utility_bill_overdue: {
    anchor: "end of the charge window",
    candidate: "no charge yet",
    daysBefore: 0,
    daysAfter: 5,
    unit: "days",
    amount: "none",
  },
  unbilled_hoa_payment_grace: {
    anchor: "today",
    candidate: "gastos comunes payment without a statement",
    daysBefore: 10,
    daysAfter: 0,
    unit: "days",
    amount: "none",
  },
  real_estate_bill_purchase: {
    anchor: "bill month",
    candidate: "purchase month",
    daysBefore: 0,
    daysAfter: 2,
    unit: "months",
    amount: "exact",
  },
  same_split: {
    anchor: "split announced",
    candidate: "the same split from another source",
    ...sym(7),
    unit: "days",
    amount: "none",
    note: "sources date one split differently (a broker's notice the day it was mailed, the price provider's event the session)",
  },
} as const satisfies Record<string, MatchWindow>;

export type MatchRelation = keyof typeof MATCH_WINDOWS;
