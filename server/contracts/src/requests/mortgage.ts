/** Request bodies of the mortgage payment routes (`server/src/routes/mortgage.ts`). */
import { z } from "zod";
import { LOAN_PAYMENT_TYPES, OUTSIDE_BALANCE_ANSWERS } from "../dto/apiConstants.js";
import { requiredText } from "./fields.js";

const required = (key: string) => z.number({ error: `${key} is required` });
const optional = (key: string) => z.number({ error: `${key} must be a number when provided` }).nullish();

/**
 * `POST /api/accounts/:id/mortgage-payments[/preview]`: the form's figures under role-named keys
 * (`_pay` in the payment currency, `_loan` in the loan currency); `MortgagePaymentInputDto`'s shape.
 */
export const mortgagePaymentBodySchema = z.object({
  occurred_on: requiredText("occurred_on is required"),
  pago_pay: required("pago_pay"),
  interes_pay: required("interes_pay"),
  incendio_pay: required("incendio_pay"),
  desgravamen_pay: optional("desgravamen_pay"),
  cuota: z.string().trim().nullish(),
  /** The lender's minimum and maximum payment, as its statement prints them. */
  min_loan: optional("min_loan"),
  max_loan: optional("max_loan"),
  amortizacion_ext_pay: optional("amortizacion_ext_pay"),
  /** The balance after the payment as the lender states it. */
  credito_restante_loan: optional("credito_restante_loan"),
});
export type MortgagePaymentBody = z.input<typeof mortgagePaymentBodySchema>;

/**
 * `PATCH /api/accounts/:id/mortgage-payments/:cuota/minimum`: a stored cuota's minimum payment
 * corrected, in the loan currency.
 */
export const mortgageMinimumEditBodySchema = z.object({
  min_loan: z.number({ error: "min_loan is required" }).positive("min_loan must be a positive number"),
});
export type MortgageMinimumEditBody = z.input<typeof mortgageMinimumEditBodySchema>;

const ymd = (key: string) => z.iso.date({ error: `${key} must be a day (YYYY-MM-DD)` });
const positive = (key: string) => z.number({ error: `${key} is required` }).positive(`${key} must be a positive number`);

const cuotaDay = z.number({ error: "cuota_day is required" }).int("cuota_day must be a whole number").min(1, "cuota_day is a day of the month").max(31, "cuota_day is a day of the month");
/** 0 is an answer, so each of these is asked and none has a default. */
const graceCuotas = z.number({ error: "grace_cuotas is required (0 when there were none)" }).int("grace_cuotas must be a whole number").nonnegative("grace_cuotas cannot be negative");
const firstCuotaNumber = z.number({ error: "first_cuota_number must be a number" }).int("first_cuota_number must be a whole number").positive("first_cuota_number must be a positive number");
const chargedOutsideBalance = z.number({ error: "charged_outside_balance_loan is required (0 when there is none)" }).nonnegative("charged_outside_balance_loan cannot be negative");
const outsideBalanceOwed = z.enum(OUTSIDE_BALANCE_ANSWERS, { error: "outside_balance_owed must be owed or not_owed" });
const agreedPayment = z.number({ error: "agreed_payment_loan is required" }).positive("agreed_payment_loan must be a positive number");

/** How a loan's cuota is set, whole: the type and what that type needs before a cuota can be logged. A field of the other type is refused. */
const loanPaymentTermsSchema = z.discriminatedUnion(
  "payment_type",
  [
    z.strictObject({ payment_type: z.literal("variable"), cuota_day: cuotaDay }),
    z.strictObject({ payment_type: z.literal("fixed"), cuota_day: cuotaDay, agreed_payment_loan: agreedPayment }),
  ],
  { error: "loan.payment_terms needs a payment_type, variable or fixed, and that type's fields" }
);
export type LoanPaymentTerms = z.input<typeof loanPaymentTermsSchema>;

/**
 * `POST /api/real-estate/properties`: a property entered by hand, and its mortgage when it has one
 * (any lender). `opened_on` is the day the figures are true: the purchase day, or any later day the
 * person starts from. `appraisal` is the property's value in the currency the person values it in
 * (`appraisal_currency`), and `loan.balance_loan` what is owed that day in the currency the loan is
 * stated in (`loan.currency`): the two need not be the same, and neither is special (UF, pesos,
 * dollars, euros). `equity_paid_pay` is what the person has paid into the property up to that day
 * (the down payment, and the capital paid since), in the currency the loan's payments are charged in
 * (`loan.payment_currency`), which is a third choice: a UF loan is paid in pesos, a dollar loan may
 * be paid in dollars.
 */
export const propertyCreateBodySchema = z.object({
  name: requiredText("name is required").max(80),
  opened_on: ymd("opened_on"),
  appraisal: positive("appraisal"),
  appraisal_currency: requiredText("appraisal_currency is required"),
  loan: z
    .object({
      /** The loan's name as the app shows it: usually the lender's. */
      name: requiredText("loan.name is required").max(80),
      currency: requiredText("loan.currency is required"),
      balance_loan: positive("loan.balance_loan"),
      payment_currency: requiredText("loan.payment_currency is required"),
      equity_paid_pay: positive("loan.equity_paid_pay"),
      payment_terms: loanPaymentTermsSchema,
      grace_cuotas: graceCuotas,
      /** Needed with months of grace, refused without them. */
      first_cuota_number: firstCuotaNumber.nullish(),
      charged_outside_balance_loan: chargedOutsideBalance,
      /** Needed when that amount is above 0, refused when it is 0. */
      outside_balance_owed: outsideBalanceOwed.nullish(),
      /** The credit whose documents wait for this loan, when the person started it from them. */
      credit: z.object({ lender: requiredText("loan.credit.lender is required"), credit_number: requiredText("loan.credit.credit_number is required") }).nullish(),
    })
    .nullish(),
});
export type PropertyCreateBody = z.input<typeof propertyCreateBodySchema>;

/**
 * `POST /api/accounts/:id/loan-cuota-matchers[/preview]`: how the loan's cuota shows at the bank,
 * taken from a bank line on file (its expense key). `pattern`, when given, is the person's shorter
 * choice of the line's words.
 */
export const loanCuotaMatcherBodySchema = z.object({
  purchase_key: requiredText("purchase_key is required"),
  pattern: z.string().trim().min(1).max(120).nullish(),
});
export type LoanCuotaMatcherBody = z.input<typeof loanCuotaMatcherBodySchema>;

/** `PUT /api/accounts/:id/loan-cuota-links`: one bank line tied to the loan, or untied from it, by hand. */
export const loanCuotaLinkBodySchema = z.object({
  purchase_key: requiredText("purchase_key is required"),
  status: z.enum(["linked", "refused"]),
});
export type LoanCuotaLinkBody = z.input<typeof loanCuotaLinkBodySchema>;

/** `POST /api/accounts/:id/loan-cuota-picks`: the bank line that paid a cuota several lines fit. */
export const loanCuotaPickBodySchema = z.object({
  cuota: z.string().min(1),
  purchase_key: z.string().min(1),
});
export type LoanCuotaPickBody = z.input<typeof loanCuotaPickBodySchema>;

/** `POST /api/accounts/:id/loan-capital-answers`: one option of a suggested payment confirmed, or (`refuse`) every option of its payment refused. */
export const loanCapitalAnswerBodySchema = z.object({
  id: z.string().min(1),
  answer: z.enum(["confirm", "refuse"]),
});
export type LoanCapitalAnswerBody = z.input<typeof loanCapitalAnswerBodySchema>;

/**
 * `POST /api/accounts/:id/loan-prepayment-settlements`: what the lender states of a confirmed
 * prepayment: the balance after it (in the loan's currency), and how it splits (in the payment's)
 * when it says so. With neither, the prepayment's simulation settles it; a split alone is for one
 * whose balance is on file.
 */
export const loanPrepaymentSettleBodySchema = z.object({
  purchase_key: requiredText("purchase_key is required"),
  balance_after_loan: z.number({ error: "balance_after_loan must be a number when provided" }).nonnegative().nullish(),
  split: z.object({ capital_pay: z.number().positive(), interest_pay: z.number().nonnegative(), charge_pay: z.number().nonnegative() }).nullish(),
});
export type LoanPrepaymentSettleBody = z.input<typeof loanPrepaymentSettleBodySchema>;

/**
 * `POST /api/accounts/:id/loan-capital-figures`: a person's answer to the capital the app proposes for a
 * prepayment (`LoanFillStopDto.proposal`), in the loan's currency. `proposed_loan` is the figure they
 * saw; `capital_loan` the same one says yes to it, and any other is their own.
 */
export const loanCapitalFigureBodySchema = z.object({
  id: requiredText("id is required"),
  proposed_loan: positive("proposed_loan"),
  capital_loan: positive("capital_loan"),
});
export type LoanCapitalFigureBody = z.input<typeof loanCapitalFigureBodySchema>;

/**
 * `POST /api/accounts/:id/loan-lender-credits`: whether a lender's credit is this loan's. No takes back what its
 * documents wrote, and they wait for their loan; yes takes back an earlier no.
 */
export const loanLenderCreditBodySchema = z.object({
  lender: requiredText("lender is required"),
  credit_number: requiredText("credit_number is required"),
  is_the_loans: z.boolean({ error: "is_the_loans must be true or false" }),
});
export type LoanLenderCreditBody = z.input<typeof loanLenderCreditBodySchema>;

/** `POST /api/accounts/:id/loan-capital-unlinks`: a debit is no down payment or prepayment of the loan. */
export const loanCapitalUnlinkBodySchema = z.object({ purchase_key: requiredText("purchase_key is required") });
export type LoanCapitalUnlinkBody = z.input<typeof loanCapitalUnlinkBodySchema>;

/**
 * `PUT /api/accounts/:id/loan-fields`: what a person states of the loan itself, for the fields of the
 * mortgage field set (`mortgageFields.ts`) the ledger has no row for. One left out is not touched;
 * null takes it back. A lender's own word on a field stands beside it and is the one read.
 */
export const loanFieldsBodySchema = z.object({
  starts_on: ymd("starts_on").nullish(),
  first_cuota_on: ymd("first_cuota_on").nullish(),
  balance_after_grace_loan: z.number().positive("balance_after_grace_loan must be a positive number").nullish(),
  payment_type: z.enum(LOAN_PAYMENT_TYPES, { error: "payment_type must be variable or fixed" }).nullish(),
  /** The day of the month each cuota is due from. */
  cuota_day: cuotaDay.nullish(),
  grace_cuotas: graceCuotas.nullish(),
  first_cuota_number: firstCuotaNumber.nullish(),
  /** What the lender charges on beyond the balance it states, in the loan's currency. */
  charged_outside_balance_loan: chargedOutsideBalance.nullish(),
  /** Whether that amount is debt too; refused with no such amount, and gone with it. */
  outside_balance_owed: outsideBalanceOwed.nullish(),
  /** The whole cuota of a loan with a fixed payment, in the loan's currency. */
  agreed_payment_loan: agreedPayment.nullish(),
  term_cuotas: z.number().int("term_cuotas must be a whole number").positive().nullish(),
  /** A fraction: 0.045 is 4.5%. */
  annual_rate: z.number().min(0).lt(1, "annual_rate is a fraction: 0.045 is 4.5%").nullish(),
  /** A cuota's life insurance ÷ the balance before it, both in the payments' currency. */
  life_insurance_factor: z.number().min(0).lt(1, "life_insurance_factor is a fraction: 0.00005 is 0.005%").nullish(),
});
export type LoanFieldsBody = z.input<typeof loanFieldsBodySchema>;

/**
 * `POST /api/accounts/:id/loan-prepayments`: a prepayment a person states with no bank debit to confirm.
 * It goes into the ledger when the cuotas before it are there. What it took off the debt is the
 * balance after it, or its split; with neither, the lender's next balance has to say.
 */
export const loanPrepaymentBodySchema = loanPrepaymentSettleBodySchema
  .omit({ purchase_key: true })
  .extend({ paid_on: ymd("paid_on"), amount_pay: positive("amount_pay") });
export type LoanPrepaymentBody = z.input<typeof loanPrepaymentBodySchema>;
