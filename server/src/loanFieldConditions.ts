/**
 * `mortgage-field-differs:<loan>:<field>`: a person typed one value of a loan and its lender states
 * another. The lender's is the one read and the person's is kept, so the person says which is right:
 * by typing the lender's, or taking theirs back. It is raised once the lender has said it on two
 * days (`differenceStreak.ts`) and ends when they agree.
 *
 * `mortgage-cuota-day-missing:<loan>`: the portal of the loan's lender is read from the cuota's day on, and
 * nobody stated it, so it is not read. It ends when the day is stated or the source is switched off.
 *
 * `mortgage-agreed-payment-outdated:<loan>`: a fixed loan was prepaid after its agreed payment was stated, so
 * the bank charges another cuota (`loanAgreedPayment.ts`). It ends when a person or the lender states the
 * payment again, the same figure included, or nothing is owed.
 *
 * `mortgage-grace-missing:<loan>`: nobody stated the loan's months of grace, its first cuota's number after
 * them or what its lender charges on beyond its balance, so its minimum and projection are not computed; or
 * that amount is stated and not whether it is owed. It ends when all are stated, or nothing is owed.
 *
 * `mortgage-charged-outside-differs:<loan>`: the lender's cuotas were charged on another amount beyond its
 * balance than the stated one (`chargedOutsideBalance`). It ends when the two agree, or the cuotas give none.
 */
import { MORTGAGE_FIELDS } from "nw-tracker-contracts";
import { accountProfile } from "./accountProfile.js";
import { propertyLoanPairsWithLoan } from "./accountRoles.js";
import { openAppMessageKeys, raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { db } from "./db.js";
import { deptoLedgerForLoan } from "./deptoLedgerFromMovements.js";
import { settleStoredStreak } from "./differenceStreak.js";
import { currencySmallestCoin } from "./displayUnits.js";
import { lastPrepaymentOn } from "./loanAgreedPayment.js";
import { chargedOutsideBalance } from "./loanGraceProposal.js";
import { firstPaidCuota, owedOutside } from "./loanSchedule.js";
import { loanTerms } from "./loanTerms.js";
import { fieldStatementsOfLoan, isPersonsStatement, type FieldStatement, type StatedLoanField } from "./loanFieldStatements.js";
import { outdatedAgreedPayment } from "./loanOutdatedPayment.js";
import { metlifeLoansWithoutCuotaDay } from "./mortgageLenderQuotes.js";
import { isLoanPaidOff } from "./mortgageScenarioPayments.js";

const KEY_PREFIX = "mortgage-field-differs:";
const NO_CUOTA_DAY_PREFIX = "mortgage-cuota-day-missing:";
const OUTDATED_PAYMENT_PREFIX = "mortgage-agreed-payment-outdated:";
const NO_GRACE_PREFIX = "mortgage-grace-missing:";
const OUTSIDE_DIFFERS_PREFIX = "mortgage-charged-outside-differs:";

export function loanFieldConditionKey(loanAccountId: number, field: StatedLoanField): string {
  return `${KEY_PREFIX}${loanAccountId}:${field}`;
}

function sameValue(a: FieldStatement["value"], b: FieldStatement["value"], currency: string | null): boolean {
  if (typeof a !== "number" || typeof b !== "number") return a === b;
  return Math.abs(a - b) <= (currency == null ? 1e-9 : currencySmallestCoin(currency) * 1.000001);
}

/**
 * What the person said of a field: typed on the loan's page, or, of the amount lent, the balance they
 * opened the ledger with on or before the day the lender granted the loan. A later opening is
 * another balance, not another word on the same one.
 */
function personsValue(loanAccountId: number, field: StatedLoanField, statements: readonly FieldStatement[]): FieldStatement["value"] | null {
  const typed = statements.find((s) => s.field === field && isPersonsStatement(s));
  if (typed) return typed.value;
  if (field !== "loan.original_principal") return null;
  const granted = statements.find((s) => s.field === "loan.starts_on" && !isPersonsStatement(s))?.value;
  const [opening] = deptoLedgerForLoan(loanAccountId);
  if (!opening || typeof granted !== "string" || opening.occurred_on > granted) return null;
  const manual = db.prepare(`SELECT 1 FROM loan_payments WHERE loan_account_id = ? AND leg = 'property' AND cuota = ? AND origin = 'manual'`).get(loanAccountId, opening.cuota);
  return manual ? opening.credito_restante_uf : null;
}

/** Run with the other mortgage conditions, after the link sync's savepoint. */
export function settleLoanFieldConditions(): void {
  const judged = new Set<string>();
  for (const { loanAccountId } of propertyLoanPairsWithLoan()) {
    const statements = fieldStatementsOfLoan(loanAccountId);
    const prepaidOn = lastPrepaymentOn(loanAccountId);
    for (const lender of statements.filter((s) => !isPersonsStatement(s))) {
      const mine = personsValue(loanAccountId, lender.field, statements);
      const key = loanFieldConditionKey(loanAccountId, lender.field);
      if (mine == null) continue;
      judged.add(key);
      // Two agreed payments with a prepayment between them are two cuotas, not two words on one. That ends the
      // streak too: a difference that stands again once the prepayment is taken back is told again.
      const twoCuotas = lender.field === "loan.agreed_payment" && prepaidOn != null && statements.some((s) => s.field === lender.field && s.stated_on < prepaidOn);
      const differs = !twoCuotas && !sameValue(mine, lender.value, lender.currency);
      settleStoredStreak(
        key,
        differs ? `${mine}|${lender.value}` : "",
        () => ({
          title: `Mortgage data to check: ${accountProfile(loanAccountId).name}`,
          body:
            `The lender (${lender.source}) states ${lender.value} for ${MORTGAGE_FIELDS[lender.field].label}, and ${mine} was typed in the app. ` +
            `The lender's is the one used, and the typed one is kept. On the loan's page, correct it if it is wrong; if the lender is, nothing has to be done but to resolve this.`,
        }),
        lender.stated_on
      );
    }
  }
  for (const key of openAppMessageKeys(KEY_PREFIX)) if (!judged.has(key)) resolveAppMessages(key);

  const unread = new Set<string>();
  for (const loanId of metlifeLoansWithoutCuotaDay()) {
    const key = `${NO_CUOTA_DAY_PREFIX}${loanId}`;
    unread.add(key);
    raiseConditionOnce(
      key,
      `Mortgage data missing: ${accountProfile(loanId).name}`,
      `Nobody stated ${MORTGAGE_FIELDS["loan.cuota_day"].label}, which says when the lender posts the next cuota, so its portal is not read on a schedule. ` +
        `Type it under the loan's data on its page.`
    );
  }
  for (const key of openAppMessageKeys(NO_CUOTA_DAY_PREFIX)) if (!unread.has(key)) resolveAppMessages(key);

  const outdated = new Set<string>();
  for (const { loanAccountId } of propertyLoanPairsWithLoan()) {
    const ask = outdatedAgreedPayment(loanAccountId);
    if (!ask) continue;
    const key = `${OUTDATED_PAYMENT_PREFIX}${loanAccountId}`;
    outdated.add(key);
    raiseConditionOnce(
      key,
      `Mortgage payment to confirm: ${accountProfile(loanAccountId).name}`,
      `The loan was prepaid on ${ask.prepaid_on}, and ${MORTGAGE_FIELDS["loan.agreed_payment"].label} on file was stated before that, on ${ask.stated_on}. ` +
        `The bank lowers the payment and keeps the term. On the loan's page, under its data, confirm the figure proposed or type the lender's.`
    );
  }
  for (const key of openAppMessageKeys(OUTDATED_PAYMENT_PREFIX)) if (!outdated.has(key)) resolveAppMessages(key);

  settleGraceConditions();
}

function settleGraceConditions(): void {
  const open = new Set<string>();
  for (const { loanAccountId } of propertyLoanPairsWithLoan()) {
    const ledger = deptoLedgerForLoan(loanAccountId);
    const [opening] = ledger;
    if (!opening || isLoanPaidOff(ledger)) continue;
    const terms = loanTerms(loanAccountId);
    const name = accountProfile(loanAccountId).name;
    const missing: StatedLoanField[] = [
      ...(terms.grace_cuotas == null ? ["loan.grace_cuotas" as const] : firstPaidCuota(terms) == null ? ["loan.first_cuota_number" as const] : []),
      ...(terms.charged_outside_balance == null ? ["loan.charged_outside_balance" as const] : []),
    ];
    if (missing.length > 0) {
      const key = `${NO_GRACE_PREFIX}${loanAccountId}`;
      open.add(key);
      raiseConditionOnce(
        key,
        `Mortgage data missing: ${name}`,
        `Nobody stated ${missing.map((f) => MORTGAGE_FIELDS[f].label).join(" nor ")}, so its minimum cuota, its projection and the amounts of its cuotas in «Upcoming» are not computed. ` +
          `On the loan's page, under its data, confirm what is proposed or type what the loan's contract says; 0 is an answer.`
      );
    }
    else if (owedOutside(terms) == null) {
      const key = `${NO_GRACE_PREFIX}${loanAccountId}`;
      open.add(key);
      raiseConditionOnce(
        key,
        `Mortgage data missing: ${name}`,
        `The lender charges on ${terms.charged_outside_balance} ${opening.loan_currency} more than the balance it states, and nobody stated ${MORTGAGE_FIELDS["loan.outside_balance_owed"].label}: ` +
          `it is not counted in the debt, and the projection is not computed. On the loan's page, under its data, say whether it is; the lender's payoff certificate shows it.`
      );
    }
    const charged = chargedOutsideBalance(ledger, terms);
    if (terms.charged_outside_balance != null && charged != null && Math.abs(charged.amount - terms.charged_outside_balance) > charged.tolerance) {
      const key = `${OUTSIDE_DIFFERS_PREFIX}${loanAccountId}`;
      open.add(key);
      raiseConditionOnce(
        key,
        `Mortgage data to check: ${name}`,
        `${terms.charged_outside_balance} ${opening.loan_currency} was stated for ${MORTGAGE_FIELDS["loan.charged_outside_balance"].label}, and the last cuotas say the lender charges on ${charged.amount} ${opening.loan_currency} more than its balance. ` +
          `The stated one is used. On the loan's page, under its data, correct it, or its rate, term or months of grace if one of those is wrong.`
      );
    }
  }
  for (const prefix of [NO_GRACE_PREFIX, OUTSIDE_DIFFERS_PREFIX]) for (const key of openAppMessageKeys(prefix)) if (!open.has(key)) resolveAppMessages(key);
}
