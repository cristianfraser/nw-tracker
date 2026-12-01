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
 * A Chilean regime (`jurisdiction: "cl"`): monthly, AFP, Isapre, gratificación. The pension fund,
 * the currencies and the day order are checked by the server (`incomeRegimes.ts`).
 */
export const clIncomeRegimeSchema = z.object({
  jurisdiction: z.literal("cl"),
  employer_name: requiredText("employer_name required"),
  /** Optional: how the app names the employer to a person; blank = none; left out on an edit = kept. */
  short_name: trimmedText.max(40, "short_name: at most 40 characters").nullish(),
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

const fraction = (field: string) =>
  z.number({ error: `${field} must be a number` }).min(0, `${field} must be between 0 and 1`).max(1, `${field} must be between 0 and 1`);
const perPeriod = (field: string) => z.number({ error: `${field} must be a number` }).nonnegative(`${field} must not be negative`);

/** A US W-2 employee's elections: the W-4 status, the 401(k) and match rates, the cafeteria amounts per pay period. */
export const usRegimeElectionsSchema = z.object({
  w4_filing_status: z.enum(["single", "married_jointly"], { error: "w4_filing_status must be single or married_jointly" }),
  retirement_401k_rate: fraction("retirement_401k_rate"),
  employer_match_rate: fraction("employer_match_rate"),
  medical: perPeriod("medical"),
  dental_vision: perPeriod("dental_vision"),
  hsa: perPeriod("hsa"),
});

/**
 * A US W-2 regime (`jurisdiction: "us"`): the employer's EIN in `employer_rut`, the ANNUAL salary,
 * paid every 14 days from `pay_anchor_date`. The EIN's form, the currency and the anchor's place in
 * the regime's days are checked by the server.
 */
export const usIncomeRegimeSchema = z.object({
  jurisdiction: z.literal("us"),
  employer_name: requiredText("employer_name required"),
  /** Optional: how the app names the employer to a person; blank = none; left out on an edit = kept. */
  short_name: trimmedText.max(40, "short_name: at most 40 characters").nullish(),
  employer_rut: requiredText("employer_rut (the EIN) required"),
  starts_on: isoDateSchema,
  ends_on: isoDateSchema.nullish(),
  pay_period: z.enum(["biweekly"], { error: "pay_period must be biweekly" }).optional(),
  pay_day_rule: z.enum(["anchor"], { error: "pay_day_rule must be anchor" }).optional(),
  pay_anchor_date: isoDateSchema,
  base_salary: z.number({ error: "base_salary must be a number" }).positive("base_salary must be positive"),
  currency: currencyCodeSchema,
  us_elections: usRegimeElectionsSchema,
});

/**
 * `POST /api/income/regimes`, `PUT /api/income/regimes/:id`: a whole regime of either payroll
 * (`jurisdiction`), its lines or elections replacing the stored ones.
 */
export const incomeRegimeSchema = z.discriminatedUnion("jurisdiction", [clIncomeRegimeSchema, usIncomeRegimeSchema], {
  error: "jurisdiction must be cl or us",
});
export type IncomeRegimeBody = z.input<typeof incomeRegimeSchema>;
export type ClIncomeRegimeBody = z.input<typeof clIncomeRegimeSchema>;
export type UsIncomeRegimeBody = z.input<typeof usIncomeRegimeSchema>;

const simulateId = z.number({ error: "id must be a number" }).int("id must be an integer").positive("id must be positive").nullish();

/**
 * `POST /api/income/regimes/simulate`: a regime body plus, when it edits a stored regime, that
 * regime's `id` — the preview combines the draft with the employer's OTHER stored regimes of the
 * month into its one payslip (a new regime's preview, without `id`, with all of them).
 */
export const incomeRegimeSimulateSchema = z.discriminatedUnion(
  "jurisdiction",
  [clIncomeRegimeSchema.extend({ id: simulateId }), usIncomeRegimeSchema.extend({ id: simulateId })],
  { error: "jurisdiction must be cl or us" }
);
export type IncomeRegimeSimulateBody = z.input<typeof incomeRegimeSimulateSchema>;
