/** Request bodies of the mortgage payment routes (`server/src/routes/mortgage.ts`). */
import { z } from "zod";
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

/** `POST /api/accounts/:id/loan-capital-unlinks`: a debit is no down payment or prepayment of the loan. */
export const loanCapitalUnlinkBodySchema = z.object({ purchase_key: requiredText("purchase_key is required") });
export type LoanCapitalUnlinkBody = z.input<typeof loanCapitalUnlinkBodySchema>;
