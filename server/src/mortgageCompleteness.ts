/**
 * Which fields of the mortgage field set (`mortgageFields.ts` in the contracts) are on file for each
 * property and its loan, who stated them, and which required ones a person still has to give. A field
 * only the other payment type has is left out. Also
 * for the credits whose documents wait for a loan the app does not have. The client only renders it.
 *
 * What the ledger holds is read from its rows (their `origin`, and whose a balance is:
 * `loanPaymentBalanceSource.ts`); what it has no row for from `loan_field_statements`. Nothing here changes a figure.
 */
import {
  MORTGAGE_FIELDS,
  MORTGAGE_FIELD_KEYS,
  figuresNeeding,
  isFieldOfLoan,
  isMortgageField,
  isRequiredField,
  isMortgageListField,
  statesMortgageField,
  type MortgageFacts,
  type MortgageField,
  type MortgageFigure,
  type LoanPaymentType,
} from "nw-tracker-contracts";
import type { MortgageCompletenessEntryDto, MortgageCompletenessResponse, MortgageFieldStatusDto, MortgageGroupGlanceDto } from "nw-tracker-contracts/dto";
import type { LoanFieldsBody } from "nw-tracker-contracts/requests/mortgage";
import { deptoPropertyIdOfAccount, propertyLoanPairs } from "./accountRoles.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";
import { isDeptoPieCuota, isDeptoPrepagoCuota, propertyAppraisalsAsc } from "./deptoDividendosLedger.js";
import { deptoLedgerForLoan } from "./deptoLedgerFromMovements.js";
import { InputError } from "./inputError.js";
import { LOAN_BENCHMARK_INDEX } from "./loanBenchmarks.js";
import { STATED_LOAN_FIELDS, fieldStatementsOfLoan, isPersonsStatement, loanFieldValue, recordPersonField } from "./loanFieldStatements.js";
import { graceProposal, requireGraceFits } from "./loanGraceProposal.js";
import { loanTerms } from "./loanTerms.js";
import { outdatedAgreedPayment } from "./loanOutdatedPayment.js";
import { settleLoanFieldConditions } from "./loanFieldConditions.js";
import { creditOfLoan, loanLenderNames, refusedCreditsOfLoan } from "./loanLenderCredits.js";
import { recordedPrepayments } from "./loanCapitalPaymentsPayload.js";
import { isBankLinked } from "./loanLedgerPayments.js";
import type { BalanceStater } from "./loanPaymentBalanceSource.js";
import { statedPrepayments } from "./loanStatedPrepayments.js";
import { loanFillStop } from "./mortgageLenderReadings.js";
import { creditsWaitingForLoan } from "./mortgageLenderConditions.js";
import { requireLoanCoins } from "./mortgagePaymentCompute.js";
import { isLoanPaidOff } from "./mortgageScenarioPayments.js";
import { factsOfCredit, missingRequiredFields } from "./mortgageWaitingReadings.js";

type PaymentRow = {
  cuota: string;
  origin: string;
  balance: number | null;
  derived: 0 | 1;
  stated_by: BalanceStater | null;
  principal: number | null;
  interest: number | null;
  fire: number | null;
  life: number | null;
  extra: number | null;
  charge: number | null;
};

/** The ledger column a payment's field is, by field; one the ledger has no column for is not listed. */
const CUOTA_COLUMNS = {
  "cuota.principal": "principal",
  "cuota.extra_principal": "extra",
  "cuota.interest": "interest",
  "cuota.insurance_fire": "fire",
  "cuota.insurance_life": "life",
  "cuota.balance_after": "balance",
} as const satisfies Partial<Record<MortgageField, keyof PaymentRow>>;
const PREPAYMENT_COLUMNS = {
  "prepayment.capital": "extra",
  "prepayment.interest": "interest",
  "prepayment.charge": "charge",
  "prepayment.balance_after": "balance",
} as const satisfies Partial<Record<MortgageField, keyof PaymentRow>>;
/** What every payment row has: its day, its amount, and its label. */
const ALWAYS_ON_A_ROW: readonly MortgageField[] = ["cuota.number", "cuota.paid_on", "cuota.total", "prepayment.paid_on", "prepayment.amount"];

type Status = Omit<MortgageFieldStatusDto, "field" | "required" | "needed_for">;
const onFile = (...sources: string[]): Status => ({ status: "on_file", sources: [...new Set(sources)].sort(), missing_rows: null });
const MISSING: Status = { status: "missing", sources: [], missing_rows: null };

/** What the app leaves out while a field of a loan is missing; only a currency with an index has a benchmark at the loan's rate, and a loan paid off has no figure of a cuota to come. */
function neededFor(field: MortgageField, status: Status, loanCurrency: string | null, paymentType: LoanPaymentType | null, paidOff = false): MortgageFigure[] {
  if (status.status !== "missing") return [];
  return figuresNeeding(field, paymentType).filter((f) => (f === "benchmark" ? loanCurrency === LOAN_BENCHMARK_INDEX : !paidOff));
}

function paymentRows(loanAccountId: number): PaymentRow[] {
  return db
    .prepare(
      `SELECT cuota, origin, balance_after_minor AS balance, balance_derived AS derived, balance_stated_by AS stated_by, principal_minor AS principal, interest_minor AS interest,
              insurance_fire_minor AS fire, insurance_life_minor AS life, extra_principal_minor AS extra, prepayment_charge_minor AS charge
       FROM loan_payments WHERE loan_account_id = ? AND leg = 'property'`
    )
    .all(loanAccountId) as PaymentRow[];
}

/** The state of a payment's field over the rows of its kind. `waiting`: payments a person confirmed that the ledger does not have yet. */
function listStatus(field: MortgageField, rows: readonly PaymentRow[], waiting: number, lenders: readonly string[]): Status {
  if (rows.length + waiting === 0) return { status: "none_yet", sources: [], missing_rows: null };
  if (ALWAYS_ON_A_ROW.includes(field)) return onFile(...(rows.length > 0 ? rows.map((r) => r.origin) : ["manual"]));
  const column = ({ ...CUOTA_COLUMNS, ...PREPAYMENT_COLUMNS } as Partial<Record<MortgageField, keyof PaymentRow>>)[field];
  if (!column) return MISSING;
  const lack = rows.filter((r) => r[column] == null).length + waiting;
  if (lack > 0) return { ...MISSING, missing_rows: lack };
  return onFile(...rows.flatMap((r) => (column === "balance" ? balanceSources(r, lenders) : [r.origin])));
}

/** Whose the balance after a payment is; the row's writer when that is not on record. */
function balanceSources(r: PaymentRow, lenders: readonly string[]): readonly string[] {
  if (r.derived === 1) return ["derived"];
  if (r.stated_by === "person") return ["manual"];
  return r.stated_by === "lender" && r.origin === "manual" ? lenders : [r.origin];
}

function entryOfProperty(propertyAccountId: number, loanAccountId: number | null): MortgageCompletenessEntryDto {
  const appraisals = propertyAppraisalsAsc(propertyAccountId);
  const rows = loanAccountId == null ? [] : paymentRows(loanAccountId);
  const ledger = loanAccountId == null ? [] : deptoLedgerForLoan(loanAccountId);
  const [opening] = ledger;
  const openingOrigin = rows.find((r) => isDeptoPieCuota(r.cuota))?.origin ?? "manual";
  const statements = loanAccountId == null ? [] : fieldStatementsOfLoan(loanAccountId);
  const lenders = loanAccountId == null ? [] : loanLenderNames(loanAccountId);
  const newest = rows.length === 0 ? undefined : ledger.filter((r) => r.credito_restante_uf != null).at(-1);
  const newestRow = rows.find((r) => r.cuota === newest?.cuota);
  const pie = opening && isDeptoPieCuota(opening.cuota) ? opening : null;
  const waitingPrepayments = (
    db.prepare(`SELECT COUNT(*) AS n FROM loan_prepayment_ties WHERE loan_account_id = ? AND property_movement_id IS NULL`).get(loanAccountId) as { n: number }
  ).n;
  const linkedPie = db
    .prepare(
      `SELECT 1 FROM flow_links l JOIN movements m ON m.flow_id = l.counterpart_flow_id
       WHERE l.kind = 'funded_deposit' AND l.depto_cuota = 'pie' AND m.account_id = ?`
    )
    .get(propertyAccountId);

  const own: Partial<Record<MortgageField, Status>> = {
    "property.name": onFile(openingOrigin),
    "property.valued_on": appraisals.length > 0 ? onFile(openingOrigin) : MISSING,
    "property.value": appraisals.length > 0 ? onFile(openingOrigin) : MISSING,
    "property.value_currency": appraisals.length > 0 ? onFile(openingOrigin) : MISSING,
    "loan.name": onFile(openingOrigin),
    "loan.lender": lenders.length > 0 ? onFile(...lenders) : MISSING,
    "loan.credit_number": loanAccountId != null && creditOfLoan(loanAccountId) ? onFile(...lenders) : MISSING,
    "loan.currency": opening ? onFile(openingOrigin) : MISSING,
    "loan.payment_currency": opening ? onFile(openingOrigin) : MISSING,
    "loan.starts_on": pie ? onFile(openingOrigin) : MISSING,
    "loan.original_principal": pie?.credito_restante_uf != null ? onFile(openingOrigin) : MISSING,
    "loan.current_balance": newestRow ? onFile(...balanceSources(newestRow, lenders)) : MISSING,
    "loan.balance_on": newestRow ? onFile(newestRow.origin) : MISSING,
    "down_payment.paid_on": pie ? onFile(openingOrigin) : MISSING,
    "down_payment.amount": pie ? onFile(openingOrigin) : MISSING,
    "down_payment.paid_by": linkedPie ? onFile("manual") : MISSING,
  };
  const status = (field: MortgageField): Status => {
    if (field.startsWith("cuota.")) return listStatus(field, rows.filter((r) => !isDeptoPieCuota(r.cuota) && !isDeptoPrepagoCuota(r.cuota)), 0, lenders);
    if (field.startsWith("prepayment.")) return listStatus(field, rows.filter((r) => isDeptoPrepagoCuota(r.cuota)), waitingPrepayments, lenders);
    // A lender's own word is what a field is read by, whoever typed it first.
    const stated = statements.filter((s) => s.field === field).map((s) => (isPersonsStatement(s) ? "manual" : s.source));
    const base = own[field] ?? MISSING;
    return stated.length > 0 ? onFile(...stated, ...base.sources) : base;
  };
  const stop = loanAccountId == null ? null : loanFillStop(loanAccountId);
  const terms = loanTerms(loanAccountId);
  const paymentType = terms.payment_type;
  const paidOff = isLoanPaidOff(ledger);
  const grantedOn = loanAccountId == null ? null : (loanFieldValue(loanAccountId, "loan.starts_on")?.value ?? null);
  if (grantedOn != null && typeof grantedOn !== "string") throw new Error(`loan ${loanAccountId}: loan.starts_on is not a day`);
  const typedPrepayments = loanAccountId == null ? [] : statedPrepayments(loanAccountId);
  const fields = MORTGAGE_FIELD_KEYS.filter((f) => (loanAccountId != null || f.startsWith("property.")) && isFieldOfLoan(f, terms)).map((field) => {
    const own = status(field);
    return {
      field,
      // After months of grace nothing else says what was owed.
      required: isRequiredField(field) || (field === "loan.balance_after_grace" && stop?.kind === "grace"),
      ...own,
      needed_for: neededFor(field, own, opening?.loan_currency ?? null, paymentType, paidOff),
    };
  });
  return {
    property_account_id: propertyAccountId,
    loan_account_id: loanAccountId,
    loan_currency: opening?.loan_currency ?? null,
    fields,
    missing_required: fields.filter((f) => f.required && f.status === "missing").map((f) => f.field),
    stated: null,
    typed: statements.filter(isPersonsStatement).map((s) => ({ field: s.field, value: s.value })),
    stop,
    outdated_payment: loanAccountId == null ? null : outdatedAgreedPayment(loanAccountId),
    grace_proposal: loanAccountId == null || paidOff ? null : graceProposal(ledger, terms, grantedOn),
    typed_prepayments: typedPrepayments.map((p) => ({
      id: p.id,
      paid_on: p.paidOn,
      amount: { value: p.amount, currency: p.paymentCurrency },
      balance_after: p.balanceAfter == null ? null : { value: p.balanceAfter, currency: p.loanCurrency },
      split: p.split,
      of_bank_movement: p.flowId != null,
    })),
    credit: loanAccountId == null ? null : creditOfLoan(loanAccountId),
    refused_credits: loanAccountId == null ? [] : refusedCreditsOfLoan(loanAccountId),
    recorded_prepayments: loanAccountId == null ? [] : recordedPrepayments(loanAccountId).map((p) => ({
      movement_id: p.leg.movement_id,
      paid_on: p.sheet.occurred_on,
      amount: { value: p.sheet.pago_clp, currency: p.sheet.payment_currency },
      balance_after: p.leg.balance_derived === 1 || p.leg.balance_after == null ? null : { value: p.leg.balance_after, currency: p.leg.loan_currency },
      split: p.leg.extra_principal == null || p.leg.interest == null ? null : { capital: p.leg.extra_principal, interest: p.leg.interest, charge: p.leg.prepayment_charge ?? 0 },
      bank_linked: isBankLinked(p),
    })),
  };
}

function entryOfCredit(lender: string, creditNumber: string): MortgageCompletenessEntryDto {
  const { cuotas, prepayments, ...single } = factsOfCredit(lender, creditNumber);
  const facts: MortgageFacts = { ...single, cuotas, prepayments };
  const missing = missingRequiredFields(facts);
  const paymentType = single.loan?.payment_type ?? null;
  return {
    property_account_id: null,
    loan_account_id: null,
    loan_currency: single.loan?.currency ?? null,
    fields: MORTGAGE_FIELD_KEYS.filter((f) => isFieldOfLoan(f, single.loan ?? {})).map((field) => {
      const required = isRequiredField(field);
      if (statesMortgageField(facts, field)) return { field, required, ...onFile(lender), needed_for: [] };
      const rows = field.startsWith("cuota.") ? cuotas : prepayments;
      const own: Status = isMortgageListField(field) && (rows ?? []).length === 0 ? { status: "none_yet", sources: [], missing_rows: null } : MISSING;
      return { field, required, ...own, needed_for: neededFor(field, own, single.loan?.currency ?? null, paymentType) };
    }),
    missing_required: missing,
    stated: { ...single, lender, credit_number: creditNumber },
    typed: [],
    stop: null,
    outdated_payment: null,
    grace_proposal: null,
    typed_prepayments: [],
    recorded_prepayments: [],
    credit: null,
    refused_credits: [],
  };
}

export function buildMortgageCompleteness(todayYmd: string = chileCalendarTodayYmd()): MortgageCompletenessResponse {
  return {
    entries: [
      ...propertyLoanPairs().map((p) => entryOfProperty(p.propertyAccountId, p.loanAccountId)),
      ...creditsWaitingForLoan(todayYmd).map((c) => entryOfCredit(c.lender, c.credit_number)),
    ],
  };
}

/** The mortgage page's word with no loan in the app: whether documents wait for one, and what they leave to a person. */
export function waitingCreditsMissing(todayYmd: string): NonNullable<MortgageGroupGlanceDto["no_loan"]> {
  const credits = creditsWaitingForLoan(todayYmd);
  const missing = new Set(credits.flatMap((c) => missingRequiredFields(factsOfCredit(c.lender, c.credit_number))));
  return { documents_waiting: credits.length > 0, missing: MORTGAGE_FIELD_KEYS.filter((f) => missing.has(f)) };
}

/** Keeps what a person states of a loan; one its lender states otherwise is a condition, and the lender's is the one read. */
export function setLoanFields(loanAccountId: number, body: LoanFieldsBody): void {
  const propertyId = deptoPropertyIdOfAccount(loanAccountId);
  const [opening] = propertyId == null || propertyId === loanAccountId ? [] : deptoLedgerForLoan(loanAccountId);
  if (!opening) throw new InputError(`account ${loanAccountId} is not a loan with a ledger`);
  const { balance_after_grace_loan = null, agreed_payment_loan = null, charged_outside_balance_loan = null } = body;
  requireLoanCoins({ balance_after_grace_loan, agreed_payment_loan, charged_outside_balance_loan }, opening.loan_currency);
  const today = chileCalendarTodayYmd();
  db.transaction(() => {
    for (const field of STATED_LOAN_FIELDS) {
      if (!isMortgageField(field)) continue;
      const own = field.slice("loan.".length);
      const key = MORTGAGE_FIELDS[field].type === "amount" ? `${own}_loan` : own;
      const value = (body as Record<string, string | number | null | undefined>)[key];
      if (value !== undefined) recordPersonField(loanAccountId, field, value, opening.loan_currency, today);
    }
    // Without months of grace there is no other first number.
    if (body.grace_cuotas === 0) recordPersonField(loanAccountId, "loan.first_cuota_number", null, opening.loan_currency, today);
    // Nor, with nothing charged on beyond the balance, anything to be owed or not.
    if (!((loanTerms(loanAccountId).charged_outside_balance ?? 0) > 0)) {
      if (body.outside_balance_owed != null) throw new InputError("outside_balance_owed is asked only when the lender charges on more than its balance: state charged_outside_balance_loan first");
      recordPersonField(loanAccountId, "loan.outside_balance_owed", null, opening.loan_currency, today);
    }
    requireGraceFits(loanTerms(loanAccountId), deptoLedgerForLoan(loanAccountId));
    settleLoanFieldConditions();
  })();
}
