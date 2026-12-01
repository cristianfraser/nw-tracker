/** Request bodies of the income-regime write routes (`server/src/routes/incomeRegimes.ts`). */
import { z } from "zod";
import { currencyCodeSchema, isoDateSchema } from "../formats/schemas.js";
import { requiredText, trimmedText } from "./fields.js";

/**
 * A health plan's price unit: a `currencies` code, which includes the UF index (`uf`, two letters)
 * beside the ISO 4217 codes. Which codes a plan takes (pesos or UF) is the server's.
 */
const planCurrencySchema = z.string().regex(/^[a-z]{2,3}$/, { message: "health_plan_currency must be a currencies code (an ISO 4217 code or uf)" });

/** One extra payslip line of a regime (the kinds a side takes, and the taxable rule, are the server's). */
export const incomeRegimeLineSchema = z.object({
  side: z.enum(["haber", "descuento"], { error: "side must be haber or descuento" }),
  kind: z.string({ error: "kind must be a payslip line kind" }),
  taxable: z.boolean({ error: "taxable must be true or false" }).nullish(),
  label: requiredText("label required"),
  amount: z.number({ error: "amount must be a number" }).positive("amount must be positive"),
  currency: currencyCodeSchema,
});
export type IncomeRegimeLineBody = z.input<typeof incomeRegimeLineSchema>;

/**
 * `POST /api/income/regimes`, `PUT /api/income/regimes/:id` and `POST /api/income/regimes/simulate`:
 * a whole regime, its lines replacing the stored ones. The pension fund, the currencies and the day
 * order are checked by the server (`incomeRegimes.ts`).
 */
export const incomeRegimeSchema = z.object({
  employer_name: requiredText("employer_name required"),
  employer_rut: trimmedText.nullish(),
  starts_on: isoDateSchema,
  ends_on: isoDateSchema.nullish(),
  pay_period: z.enum(["monthly"], { error: "pay_period must be monthly" }).optional(),
  pay_day_rule: z.enum(["last_business_day"], { error: "pay_day_rule must be last_business_day" }).optional(),
  contract_type: z.enum(["indefinite", "fixed_term"], { error: "contract_type must be indefinite or fixed_term" }),
  base_salary: z.number({ error: "base_salary must be a number" }).positive("base_salary must be positive"),
  currency: currencyCodeSchema,
  gratification: z.enum(["legal", "none"], { error: "gratification must be legal or none" }),
  pension_fund: requiredText("pension_fund required"),
  health_plan_amount: z.number({ error: "health_plan_amount must be a number" }).positive("health_plan_amount must be positive").nullish(),
  health_plan_currency: planCurrencySchema.nullish(),
  lines: z.array(incomeRegimeLineSchema).optional(),
});
export type IncomeRegimeBody = z.input<typeof incomeRegimeSchema>;

/**
 * `POST /api/income/regimes/simulate`: a regime body plus, when it edits a stored regime, that
 * regime's `id` — the preview combines the draft with the employer's OTHER stored regimes of the
 * month into its one payslip (a new regime's preview, without `id`, with all of them).
 */
export const incomeRegimeSimulateSchema = incomeRegimeSchema.extend({
  id: z.number({ error: "id must be a number" }).int("id must be an integer").positive("id must be positive").nullish(),
});
export type IncomeRegimeSimulateBody = z.input<typeof incomeRegimeSimulateSchema>;
