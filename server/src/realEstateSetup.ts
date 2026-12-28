/**
 * A property, and its mortgage when it has one, entered by hand (`POST /api/real-estate/properties`):
 * what an importer's keys give the owner's own depto, for anyone and any lender.
 *
 * The two accounts are created under the keyed identities whose triggers give the `property` and
 * `loan_of` roles (`accountIdentityKeys.ts`), so nothing here writes a role. The ledger's opening
 * row is the «pie»: what the person had paid into the property on `opened_on` and what was owed
 * that day, with the property's appraisal of that day beside it. From there the ledger is the same
 * as any other: cuotas are logged on the loan (`mortgagePaymentCreate.ts`), or come from the
 * lender's documents, the ones that were waiting for the loan included (`mortgageLenderReadings.ts`).
 *
 * A property with no loan gets its account and its appraisal and no ledger: it is listed without a
 * value, since a property's value is net equity from a ledger and `loan_payments` needs a loan.
 */
import { HOME_CURRENCY } from "nw-tracker-contracts/dto/apiConstants";
import type { PropertyCreateResponse } from "nw-tracker-contracts/dto";
import type { PropertyCreateBody } from "nw-tracker-contracts/requests/mortgage";
import { loanAccountImportKey, propertyAccountImportKey } from "./accountIdentityKeys.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";
import { coreCurrencyCodes, displayUnitCodes, isLoadedCurrency } from "./displayUnits.js";
import {
  deptoPaymentHumanNote,
  insertLoanPaymentRow,
  loanPaymentColumnsFromPaymentRow,
  upsertPropertyAppraisal,
  loanCurrencyClpRate,
  propertyLegFlowKind,
} from "./deptoDividendosLedger.js";
import { createImportedAccount, insertImportedAccount } from "./importedAccounts.js";
import { recordPersonField } from "./loanFieldStatements.js";
import { requireGraceFits } from "./loanGraceProposal.js";
import { factsOfCredit } from "./mortgageWaitingReadings.js";
import { requestExpenseLinkSync } from "./expenseLinkSync.js";
import { InputError } from "./inputError.js";
import { markBalanceStatedBy } from "./loanPaymentBalanceSource.js";
import { recordLoanLenderCredit } from "./loanLenderCredits.js";
import { creditsWaitingForLoan } from "./mortgageLenderConditions.js";
import { applyWaitingLenderReadings } from "./mortgageLenderReadings.js";
import { requireLoanCoins } from "./mortgagePaymentCompute.js";
import { insertMovement } from "./movementWrites.js";
import { convertFlowOrNull } from "./rates.js";
import { seedLiabilitiesTree } from "./seedLiabilitiesTree.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

const PROPERTY_GROUP_SLUG = "real_estate__property";
const LOAN_GROUP_SLUG = "liabilities__mortgage";

/** A property key no account uses yet: the name's letters and digits, numbered when taken. */
function freePropertyKey(name: string): string {
  const base =
    name
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "") || "property";
  const taken = (key: string): boolean =>
    db.prepare(`SELECT 1 FROM accounts WHERE import_key IN (?, ?)`).get(propertyAccountImportKey(key), loanAccountImportKey(key)) != null;
  for (let n = 1; ; n += 1) {
    const key = n === 1 ? base : `${base}_${n}`;
    if (!taken(key)) return key;
  }
}

/** The person started the loan from a credit's documents: it is that credit's, and its cuotas are walked from the figures given. */
function recordCreditOfWaitingDocuments(loanId: number, credit: { lender: string; credit_number: string }): void {
  const waits = creditsWaitingForLoan(chileCalendarTodayYmd()).some((c) => c.lender === credit.lender && c.credit_number === credit.credit_number);
  if (!waits) throw new InputError("the documents this loan was started from no longer wait: reload the page", 409);
  recordLoanLenderCredit(loanId, credit.lender, credit.credit_number);
}

/** Keeps how the loan's cuota is set, and its grace, as the person's word, but for what the documents it was started from state: that is the lender's. */
function recordLoanTerms(loanId: number, loan: NonNullable<PropertyCreateBody["loan"]>, currency: string, credit: { lender: string; credit_number: string } | null): void {
  const stated = credit ? factsOfCredit(credit.lender, credit.credit_number).loan : undefined;
  const today = chileCalendarTodayYmd();
  const terms = loan.payment_terms;
  const keep = (field: "payment_type" | "cuota_day" | "grace_cuotas" | "first_cuota_number" | "charged_outside_balance" | "outside_balance_owed" | "agreed_payment", value: string | number) => {
    if (stated?.[field] !== value) recordPersonField(loanId, `loan.${field}`, value, currency, today);
  };
  keep("payment_type", terms.payment_type);
  keep("cuota_day", terms.cuota_day);
  if (terms.payment_type === "fixed") keep("agreed_payment", terms.agreed_payment_loan);
  keep("grace_cuotas", loan.grace_cuotas);
  if (loan.first_cuota_number != null) keep("first_cuota_number", loan.first_cuota_number);
  keep("charged_outside_balance", loan.charged_outside_balance_loan);
  if (loan.outside_balance_owed != null) keep("outside_balance_owed", loan.outside_balance_owed);
}

export function createPropertyByHand(body: PropertyCreateBody): PropertyCreateResponse {
  const loan = body.loan ?? null;
  const appraisalCurrency = body.appraisal_currency.trim().toLowerCase();
  const loanCurrency = loan != null ? loan.currency.trim().toLowerCase() : null;
  const paymentCurrency = loan != null ? loan.payment_currency.trim().toLowerCase() : null;
  for (const code of [appraisalCurrency, loanCurrency, paymentCurrency]) {
    if (code == null) continue;
    if (!isLoadedCurrency(code)) throw new InputError(`no currency ${code} is on file`);
    if (loanCurrencyClpRate(code, body.opened_on) == null) {
      throw new InputError(`no ${code} rate is on file on or before ${body.opened_on}: the figures cannot be read in pesos`);
    }
  }
  // A payment is a movement of money: an index like the UF states a loan, and nothing is charged in it.
  if (paymentCurrency != null && !coreCurrencyCodes().includes(paymentCurrency)) {
    throw new InputError(`payments cannot be charged in ${paymentCurrency}: choose one of ${coreCurrencyCodes().join(", ")}`);
  }
  requireLoanCoins({ appraisal: body.appraisal }, appraisalCurrency);
  if (loan != null && loanCurrency != null) {
    const agreed = loan.payment_terms.payment_type === "fixed" ? loan.payment_terms.agreed_payment_loan : null;
    requireLoanCoins({ balance_loan: loan.balance_loan, agreed_payment_loan: agreed, charged_outside_balance_loan: loan.charged_outside_balance_loan }, loanCurrency);
    if ((loan.grace_cuotas > 0) !== (loan.first_cuota_number != null)) {
      throw new InputError("the first cuota's number is asked of a loan with months of grace, and only of one");
    }
    if ((loan.charged_outside_balance_loan > 0) !== (loan.outside_balance_owed != null)) {
      throw new InputError("whether the amount charged on beyond the balance is owed is asked when there is one, and only then");
    }
    requireGraceFits({ grace_cuotas: loan.grace_cuotas, first_cuota_number: loan.first_cuota_number ?? null, term_cuotas: null }, []);
  }
  if (loan != null && paymentCurrency != null) requireLoanCoins({ equity_paid_pay: loan.equity_paid_pay }, paymentCurrency);
  // The opening row is a flow of that day, and every page converts it into the unit asked for.
  const flowCurrency = paymentCurrency ?? HOME_CURRENCY;
  const noRate = displayUnitCodes().filter((unit) => convertFlowOrNull(1, flowCurrency, unit, body.opened_on) == null);
  if (noRate.length > 0) {
    throw new InputError(`no ${noRate.join(", ")} rate is on file on or before ${body.opened_on}: start from a later day`);
  }
  return db.transaction((): PropertyCreateResponse => {
    const key = freePropertyKey(body.name);
    const propertyId = createImportedAccount({
      assetGroupSlug: PROPERTY_GROUP_SLUG,
      name: body.name,
      importKey: propertyAccountImportKey(key),
    });
    upsertPropertyAppraisal(propertyId, body.opened_on, body.appraisal, appraisalCurrency);
    if (loan == null || loanCurrency == null || paymentCurrency == null) return { property_account_id: propertyId, loan_account_id: null };

    const loanId = insertImportedAccount({ assetGroupSlug: LOAN_GROUP_SLUG, name: loan.name, importKey: loanAccountImportKey(key) });
    // A loan's place is the liabilities tree, built from the `loan_of` roles.
    seedLiabilitiesTree();
    const pie = {
      cuota: "pie",
      occurred_on: body.opened_on,
      amount_clp: loan.equity_paid_pay,
      credito_restante_uf: loan.balance_loan,
      min_uf: null,
      max_uf: null,
      amortizacion_clp: null,
      amortizacion_ext_clp: null,
      interes_clp: null,
      incendio_clp: null,
      desgravamen_clp: null,
    };
    const movementId = insertMovement({
      accountId: propertyId,
      amount: pie.amount_clp,
      currency: paymentCurrency,
      occurredOn: pie.occurred_on,
      note: deptoPaymentHumanNote("property", "pie", true),
      ...(propertyLegFlowKind(paymentCurrency) ? { flowKind: propertyLegFlowKind(paymentCurrency) } : {}),
      evidence: APP_EVIDENCE,
    });
    insertLoanPaymentRow({
      movement_id: movementId,
      loan_account_id: loanId,
      leg: "property",
      origin: "manual",
      ...loanPaymentColumnsFromPaymentRow(pie, loanCurrency, paymentCurrency),
    });
    markBalanceStatedBy([movementId], "person");
    recordLoanTerms(loanId, loan, loanCurrency, loan.credit ?? null);
    if (loan.credit) recordCreditOfWaitingDocuments(loanId, loan.credit);
    // What the lender already stated of this loan goes in with it.
    applyWaitingLenderReadings();
    // The bank debits that paid the down payment are found now, not at the next import.
    requestExpenseLinkSync();
    return { property_account_id: propertyId, loan_account_id: loanId };
  })();
}
