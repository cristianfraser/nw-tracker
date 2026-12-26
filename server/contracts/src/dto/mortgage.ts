import type { DisplayUnitCode } from "./core.js";
import type { Money } from "./flows.js";
import type { MortgageFacts, MortgageField, MortgageFigure } from "../mortgageFields.js";

/** One deposit event in the response's `unit` (at its own day's rate) and the running total. */
export interface DepositInflowEventInUnit {
  occurred_on: string;
  amt: number;
  cumulative: number;
}

/** The account detail bundle's deposit timelines — same merge as charts / summary deposits, in `unit`. */
export interface AccountDepositInflowsResponse {
  account_id: number;
  /** The currency every amount is in: the request's display unit. */
  unit: DisplayUnitCode;
  /** All external capital (includes state bonus). */
  total: number;
  /** Personal deposits only (excludes `state_bonus`). */
  display_total: number;
  events: DepositInflowEventInUnit[];
  display_events: DepositInflowEventInUnit[];
  /** APV-A state bonus rows (`state_bonus`). */
  state_contribution_total: number;
  state_contribution_events: DepositInflowEventInUnit[];
}

/**
 * One payment row of a loan's ledger (`GET /api/portfolio-groups/:slug/mortgage-ledger`, the account
 * detail bundle's `mortgageLedger`, the payment form's preview). A loan is stated in one currency
 * and paid in another (`loan_payments`: a UF mortgage paid in pesos), so every figure names its
 * ROLE, not a currency: a key ending `_loan` is in `loan_currency`, one ending `_pay` in
 * `payment_currency`.
 */
export interface DeptoMortgageSheetRow {
  cuota: string;
  occurred_on: string;
  /** The currency the lender states the balance and the minimum / maximum payment in. */
  loan_currency: string;
  /** The currency the payment and its parts are charged in. */
  payment_currency: string;
  pago_pay: number;
  pago_loan: number | null;
  pct_dividendo: string | null;
  /** `payment_currency` per unit of `loan_currency` on the row's day. */
  loan_rate_day: number | null;
  mm_pct: string | null;
  yy_pct: string | null;
  tasa_plus: number | null;
  credito_restante_loan: number | null;
  /** What is owed after the payment: the lender's balance, and from the first cuota on what is stated to be owed beyond it. */
  owed_loan: number | null;
  pct_credito_loan: string | null;
  restante_pay: number | null;
  pct_de_total: string | null;
  delta_credito_pay: number | null;
  valor_neto_loan: number | null;
  valor_neto_pay: number | null;
  pagado_neto_loan: number | null;
  delta_valor_neto_pay: number | null;
  valor_vivienda_loan: number | null;
  valor_vivienda_pay: number | null;
  min_loan: number | null;
  max_loan: number | null;
  incendio_pay: number | null;
  incendio_loan: number | null;
  desgravamen_pay: number | null;
  desgravamen_loan: number | null;
  total_seguros_loan: number | null;
  total_seguros_pay: number | null;
  seguros_interes_loan: number | null;
  seguros_interes_pay: number | null;
  amortizacion_pay: number | null;
  amortizacion_loan: number | null;
  amortizacion_ext_pay: number | null;
  amortizacion_ext_loan: number | null;
  amortizacion_total_loan: number | null;
  amortizacion_total_pay: number | null;
  interes_pay: number | null;
  interes_loan: number | null;
  /** A prepago's prepayment charge (the lender's comisión, a cost beside its accrued interest); null on a cuota. */
  prepayment_charge_pay: number | null;
  prepayment_charge_loan: number | null;
  delta_credito_amort_pay: number | null;
  interes_oculto_pay: number | null;
  interes_oculto_b_pay: number | null;
  interes_real_pay: number | null;
  interes_calculado_loan: number | null;
  amort_interes_text: string | null;
  pago_acumulado_pay: number | null;
  amort_acum_pay: number | null;
  interes_acum_pay: number | null;
}

/** The ledger's header figures; `_loan` / `_pay` keys as on {@link DeptoMortgageSheetRow}. */
export interface AccountMortgageLedgerMeta {
  loan_currency: string;
  payment_currency: string;
  valor_vivienda_loan: number | null;
  hipoteca_tras_pie_loan: number | null;
  pie_pay: number | null;
  pie_loan: number | null;
  row_count: number;
}

export type DeptoPaymentScenarioTerm = 30 | 25 | 20 | 15 | 12 | 10 | 5 | "max";

/** One term's payment, in its row's `loan_currency` and `payment_currency`. */
export interface DeptoPaymentScenarioCell {
  term: DeptoPaymentScenarioTerm;
  payment_loan: number | null;
  payment_pay: number | null;
}

/** Reference only — min/max payment scenarios from the loan ledger (not movements). */
export interface DeptoPaymentScenarioRow {
  /** Schedule date (the loan's cuota day), not bank payment date. */
  occurred_on: string;
  cuota: string;
  loan_currency: string;
  payment_currency: string;
  min_payment_loan: number | null;
  min_payment_pay: number | null;
  scenarios: DeptoPaymentScenarioCell[];
  /** Projected upcoming installment (shown as first row). */
  is_next_payment?: boolean;
  /** The next row's minimum and maximum are the lender's quote (`mortgage_lender_quotes`), not a projection. */
  quoted?: boolean;
}

/** A bank line that pays the mortgage cuota (mirror of server/src/mortgagePaymentCardMatch.ts). */
export interface MortgageCardLine {
  /** `card`: a card statement line; `account`: a debit of a checking account or cuenta vista (`line_id` is the movement's). */
  source: "card" | "account";
  line_id: number;
  account_id: number;
  account_name: string;
  date: string;
  merchant: string;
  /** What the card was charged, in the loan's payment currency. */
  amount: Money;
}

export type MortgageCardMatchStatus = "matched" | "awaiting_card_line" | "ambiguous";

export interface MortgagePaymentCardMatch {
  cuota: string;
  paid_on: string;
  /** The cuota's payment as the ledger holds it. */
  pago: Money;
  status: MortgageCardMatchStatus;
  line: MortgageCardLine | null;
}

export interface AccountMortgageLedgerResponse {
  account_id: number;
  has_sheet_rows: boolean;
  meta: AccountMortgageLedgerMeta | null;
  rows: DeptoMortgageSheetRow[];
  payment_scenarios?: DeptoPaymentScenarioRow[];
  /**
   * Present on a loan with a fixed payment, which has no scenarios: its next cuota at the agreed payment, null when
   * there is none. `awaiting_since`: the day of a prepayment the payment on file was stated before; the figures are
   * then null until somebody states the new one.
   */
  agreed_next?: { cuota: string; occurred_on: string; payment_loan: number | null; payment_pay: number | null; awaiting_since: string | null } | null;
  /** One entry per regular (numeric-label) cuota in `rows`, keyed by `cuota`. */
  card_matches: MortgagePaymentCardMatch[];
  /** Bank lines tied to the loan that no ledger cuota claimed. */
  card_lines_without_payment: MortgageCardLine[];
}

/** UF-timing reminder for the CC-paid mortgage cuota (global toast). See server/src/mortgageUfReminder.ts. */
export interface MortgageUfReminder {
  show: boolean;
  mode: "wait" | "pay_today" | null;
  reason: "no_cc_mortgage_line" | "already_paid" | "uf_unavailable" | "not_qualified" | "off_here" | null;
  cycle_month: string | null;
  window_start: string | null;
  window_end: string | null;
  cierre_iso: string | null;
  pay_after_iso: string | null;
  next_billing_month: string | null;
  uf_now: number | null;
  uf_best: number | null;
  best_pay_date: string | null;
  horizon_limited: boolean;
  card_last4: string | null;
}

/** A bank line the person can take a cuota matcher from, or tie to the loan by hand. */
export interface LoanCuotaCandidateLine {
  purchase_key: string;
  source: "card" | "account";
  account_id: number;
  account_name: string;
  date: string;
  /** The bank's text for the movement. */
  merchant: string;
  amount: Money;
  /** The words a matcher taken from this line would hold (the text without its numbers). */
  suggested_pattern: string;
}

/** A declared matcher: the account that pays the cuota and the words the bank prints for it. */
export interface LoanCuotaMatcherDto {
  id: number;
  paying_account_id: number;
  paying_account_name: string;
  pattern: string;
}

/** A bank line tied to the loan, with the ledger cuota it paid (null: its detail is not in the ledger yet). */
export interface LoanCuotaLinkedLine extends LoanCuotaCandidateLine {
  cuota: string | null;
  link_source: "auto" | "manual";
}

/** A ledger cuota several bank lines fit equally: paired with none until the person picks the one that paid it. */
export interface LoanCuotaToPick {
  cuota: string;
  paid_on: string;
  amount: Money;
  lines: LoanCuotaCandidateLine[];
}

/** `GET /api/accounts/:id/loan-cuota-links`: how a loan's cuotas show at the bank. */
export interface LoanCuotaLinksResponse {
  loan_account_id: number;
  matchers: LoanCuotaMatcherDto[];
  linked: LoanCuotaLinkedLine[];
  to_pick: LoanCuotaToPick[];
  capital: LoanCapitalPaymentsDto;
}

/** A bank debit of a down payment or a prepayment. */
export interface LoanCapitalDebitDto {
  purchase_key: string;
  account_name: string;
  date: string;
  merchant: string;
  amount: Money;
  /** The bank's own fee inside `amount`; null when it has none. */
  fee: Money | null;
  /** Already linked (a suggestion can complete a payment linked in part). */
  linked: boolean;
}

/** Which payment of capital: a prepayment has its number once the ledger has it. */
export interface LoanCapitalPaymentName {
  kind: "down_payment" | "prepayment";
  number: number | null;
}

/** A payment of capital and the sets of debits that may have paid it, for the person to confirm one or refuse all. */
export interface LoanCapitalSuggestion extends LoanCapitalPaymentName {
  paid_on: string;
  /** What the ledger row, or the simulation, states. */
  amount: Money;
  options: { id: string; debits: LoanCapitalDebitDto[] }[];
  simulation: { quoted_on: string; capital_loan: Money; capital: Money; interest: Money; commission: Money; total: Money } | null;
  /** Confirming writes the whole payment; false: its split waits for the lender's figures. */
  split_ready: boolean;
}

/** A loan's down payment and prepayments at the bank (server `loanCapitalPayments.ts`). */
export interface LoanCapitalPaymentsDto {
  suggestions: LoanCapitalSuggestion[];
  /**
   * Confirmed prepayments the lender's figures are missing for: all of them, or (`balance_on_file`)
   * only how it splits. `split_ready`: its simulation can settle it now.
   */
  waiting: { debit: LoanCapitalDebitDto; balance_on_file: boolean; split_ready: boolean }[];
  linked: (LoanCapitalPaymentName & { paid_on: string; amount: Money; debits: LoanCapitalDebitDto[] })[];
}

export type LoanCapitalAnswer = "confirm" | "refuse";

/** What declaring a matcher would tie (`…/loan-cuota-matchers/preview`), or tied (`…/loan-cuota-matchers`). */
export interface LoanCuotaMatcherResult {
  pattern: string;
  paying_account_id: number;
  lines: LoanCuotaCandidateLine[];
}

/** `POST /api/real-estate/properties`. */
export interface PropertyCreateResponse {
  property_account_id: number;
  loan_account_id: number | null;
}

/**
 * Whether one field of the mortgage field set (`mortgageFields.ts`) is on file for a loan. `none_yet`:
 * a payment's field of a loan with no such payment, so nothing is missing.
 */
export interface MortgageFieldStatusDto {
  field: MortgageField;
  required: boolean;
  status: "on_file" | "missing" | "none_yet";
  /** Who stated it: `manual` (typed in the app), `import` (an importer's file), `derived` (worked out from other figures), or a lender's slug. */
  sources: string[];
  /** Of a payment's field: how many payments lack it. */
  missing_rows: number | null;
  /** The figures the app does not compute while the field is missing; empty when it is on file. */
  needed_for: MortgageFigure[];
}

/** What a waiting lender's documents state of the property, the loan and the down payment: a person starts the loan from it and gives the rest. */
export type MortgageStatedLoanDto = Pick<MortgageFacts, "property" | "loan" | "down_payment"> & { lender: string; credit_number: string };

/**
 * Why the lender's cuotas stop short of its last one (`loanFillForward.ts`). `unexplained`: the debt moved
 * by `amount` between the two days and nothing on file says why; `prepayment`: the one of `payment_on`
 * needs the balance after it; `capital`: the app worked out what the one of `payment_on` took off the debt,
 * and a person has to say yes to it (`proposal`); `order`: that balance fits before and after the cuota of its day, so its split is needed; `grace`: the debt after the months of grace is not stated (`amount`: what
 * it was if no prepayment is missing); `missing_cuotas`; `differs`: `detail` says how.
 */
export interface LoanFillStopDto {
  kind: "unexplained" | "capital" | "prepayment" | "order" | "grace" | "missing_cuotas" | "differs";
  from_on: string;
  to_on: string;
  /** In the loan's currency. */
  amount: number | null;
  loan_currency: string;
  payment_on: string | null;
  detail: string | null;
  /** Of a `capital` stop, and only of one. */
  proposal: LoanCapitalProposalDto | null;
}

/** What a prepayment took off the debt by the lender's balances, when no document states it. */
export interface LoanCapitalProposalDto {
  /** Names the prepayment in the answer (`POST …/loan-capital-figures`). */
  id: string;
  paid_on: string;
  /** What was paid, without the bank's fee. */
  amount: Money;
  /** The figure proposed, in the loan's currency. */
  capital: Money;
  /** Another figure a person confirmed for it, which the balances no longer give. */
  confirmed_before: Money | null;
  /** What a yes writes: how many payments, up to which day, and what is owed after the last. */
  writes: { payments: number; until_on: string; balance: Money };
}

/** A prepayment a person typed that waits for the cuotas before it. */
export interface LoanStatedPrepaymentDto {
  id: number;
  paid_on: string;
  amount: Money;
  balance_after: Money | null;
  split: { capital: number; interest: number; charge: number } | null;
  /** The figures given for a confirmed bank movement: its day and amount are the movement's. */
  of_bank_movement: boolean;
}

/** A prepayment a person typed that is in the ledger, named by its movement. */
export interface LoanRecordedPrepaymentDto {
  movement_id: number;
  paid_on: string;
  amount: Money;
  /** The balance after it, when somebody stated it: null, the app worked it out. */
  balance_after: Money | null;
  split: { capital: number; interest: number; charge: number } | null;
  /** A person linked a bank movement to it: that link goes first. */
  bank_linked: boolean;
}

/** A fixed loan's agreed payment stated before its last prepayment, and what the app proposes for the new one (server `loanOutdatedPayment.ts`). */
export interface LoanOutdatedPaymentDto {
  stated: Money;
  stated_on: string;
  prepaid_on: string;
  /** The level payment of `balance` over the `cuotas` left of the term at the stated rate, plus `insurance`, the last cuota's; null when one of them is not on file. */
  proposal: { payment: Money; insurance: Money; balance: Money; cuotas: number } | null;
}

/**
 * What the app proposes for the data of a loan's grace, from the figures its lender stated (server
 * `loanGraceProposal.ts`); a person confirms it or types their own. Null where the ledger does not tell.
 */
export interface LoanGraceProposalDto {
  grace: { cuotas: number; first_cuota_number: number } | null;
  /** The amount beyond the stated balance that `cuotas` cuotas were charged on. */
  outside_balance: { amount: Money; cuotas: number } | null;
  /** The stated amount beyond the balance, while nobody said whether it is owed too. */
  owed_question: Money | null;
}

export interface MortgageCompletenessEntryDto {
  /** Null while the property is not in the app: the documents of `stated` wait for it. */
  property_account_id: number | null;
  loan_account_id: number | null;
  loan_currency: string | null;
  fields: MortgageFieldStatusDto[];
  /** The required fields a person still has to give. */
  missing_required: MortgageField[];
  stated: MortgageStatedLoanDto | null;
  /** What the person typed of a field its lender does not state, or states otherwise. */
  typed: { field: MortgageField; value: number | string }[];
  /** Where the lender's cuotas stop, when some wait. */
  stop: LoanFillStopDto | null;
  /** The agreed payment to state again, when a prepayment outdated it. */
  outdated_payment: LoanOutdatedPaymentDto | null;
  /** Null once the loan's grace data is stated, and while there is nothing to propose. */
  grace_proposal: LoanGraceProposalDto | null;
  /** What the person typed and the ledger has not reached. */
  typed_prepayments: LoanStatedPrepaymentDto[];
  /** What the person typed and the ledger has. */
  recorded_prepayments: LoanRecordedPrepaymentDto[];
  /** The lender's credit the loan is known by, which a person can say is not its; and the ones they said so of. */
  credit: { lender: string; credit_number: string } | null;
  refused_credits: { lender: string; credit_number: string }[];
}

/** `GET /api/real-estate/completeness`: every property and its loan, then every credit whose documents wait for one. */
export interface MortgageCompletenessResponse {
  entries: MortgageCompletenessEntryDto[];
}
