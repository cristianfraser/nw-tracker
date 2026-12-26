/**
 * What describes a property with its mortgage, whoever states it: one table of fields, for any
 * lender and any currency. A source declares which of them it supplies ({@link MortgageFieldSupply})
 * and what it sends is held to that ({@link mortgageFactsSchema}); the server says of each loan which
 * are on file and which a person still has to give (`mortgageCompleteness.ts`).
 *
 * `required` is what the ledger cannot be built, or read right, without: the opening row (the
 * property's value, the amount lent, the down payment) and what each payment has to state. An
 * optional field prefills, checks or explains.
 *
 * Amounts come in two currencies: the one the loan is stated in and the one its payments are charged
 * in (a UF loan paid in pesos). The property's value names its own.
 */
import { z } from "zod";
import { LOAN_PAYMENT_TYPES, OUTSIDE_BALANCE_ANSWERS, type LoanPaymentType, type OutsideBalanceAnswer } from "./dto/apiConstants.js";

/** `count` starts at 1; `whole` may be 0, which is an answer. */
type FieldType = "text" | "day" | "month_day" | "count" | "whole" | "currency" | "rate" | "amount" | "payment_type" | "outside_answer";
export { LOAN_PAYMENT_TYPES, type LoanPaymentType };
/** The currency an amount is in: the loan's, the payments', or the one the property is valued in. */
type FieldUnit = "loan" | "payment" | "value";
/** What the app computes of a loan from its own data. */
export type MortgageFigure = "next_cuota" | "minimum_cuota" | "projection" | "benchmark" | "life_insurance";
type FieldSpec = {
  type: FieldType;
  unit?: FieldUnit;
  required: boolean;
  /** The field's name in a message; pages use `mortgageFields.<key>` of the client's texts. */
  label: string;
  meaning: string;
  /** The figures that are not computed without it. */
  needed_for?: readonly MortgageFigure[];
  /** The only payment type whose loans have the field; left out, both do. */
  only_for?: LoanPaymentType;
};

export const MORTGAGE_FIELDS = {
  "property.name": { type: "text", required: true, label: "the property's name", meaning: "What the person calls the property." },
  "property.valued_on": { type: "day", required: true, label: "the day of the property's value", meaning: "The day the value is true for: on or before the day the ledger opens." },
  "property.value": { type: "amount", unit: "value", required: true, label: "the property's value", meaning: "Its price or appraisal; less what is owed, it is the property's net equity." },
  "property.value_currency": { type: "currency", required: true, label: "the currency of the property's value", meaning: "The currency the property is valued in; it need not be the loan's." },
  "loan.name": { type: "text", required: true, label: "the loan's name", meaning: "What the app calls the loan, usually its lender." },
  "loan.lender": { type: "text", required: false, label: "the lender", meaning: "The lender's slug, as its documents name it." },
  "loan.credit_number": { type: "text", required: false, label: "the credit number", meaning: "The lender's number for the loan: with the lender, what its documents are matched by." },
  "loan.currency": { type: "currency", required: true, label: "the loan's currency", meaning: "The currency the lender states the debt in." },
  "loan.payment_currency": { type: "currency", required: true, label: "the currency of the payments", meaning: "The currency the cuotas and prepayments are charged in." },
  "loan.starts_on": { type: "day", required: true, label: "the loan's start day", meaning: "The day the lender granted the loan; the ledger opens then, or on a later day the person starts from." },
  "loan.original_principal": { type: "amount", unit: "loan", required: true, label: "the amount lent", meaning: "What was owed the day the ledger opens: the amount lent, or the balance of the later day started from." },
  "loan.balance_after_grace": { type: "amount", unit: "loan", required: false, label: "the debt when the first cuota was due", meaning: "What was owed after months of grace whose interest the lender added to the debt; needed only then." },
  "loan.payment_type": { type: "payment_type", required: true, label: "the payment type", meaning: "Whether the person pays an agreed cuota (fixed) or chooses what to pay above a minimum (variable). Nothing infers it: the lender states it or a person picks it.", needed_for: ["next_cuota", "minimum_cuota", "projection"] },
  "loan.cuota_day": { type: "month_day", required: false, label: "the cuota's day of the month", meaning: "The day of the month each cuota is due from; in a shorter month, its last day.", needed_for: ["next_cuota", "minimum_cuota", "projection"] },
  "loan.agreed_payment": { type: "amount", unit: "loan", required: false, only_for: "fixed", label: "the agreed payment", meaning: "The whole cuota as agreed with the lender, its insurance included.", needed_for: ["next_cuota", "projection"] },
  "loan.term_cuotas": { type: "count", required: false, label: "the number of cuotas", meaning: "How many months the loan was granted for, a cuota each, the months of grace among them.", needed_for: ["minimum_cuota", "projection"] },
  "loan.grace_cuotas": { type: "whole", required: true, label: "the months of grace", meaning: "How many of the term's first months pay nothing while their interest is added to the debt; 0 when the first month pays.", needed_for: ["minimum_cuota", "projection"] },
  "loan.first_cuota_number": { type: "count", required: false, label: "the first paid cuota's number", meaning: "The number the lender gives the first cuota that pays something after the months of grace: 1, or one more than those months when it numbers them too. A loan with no months of grace starts at 1 and has no such question.", needed_for: ["minimum_cuota", "projection"] },
  "loan.charged_outside_balance": { type: "amount", unit: "loan", required: true, label: "the amount charged on beyond the stated balance", meaning: "The lender charges its interest and works out its cuotas on the balance it states plus this amount, which no cuota or prepayment changes; 0 when it charges on the balance it states. It is not debt by itself: loan.outside_balance_owed says.", needed_for: ["minimum_cuota", "projection"] },
  "loan.outside_balance_owed": { type: "outside_answer", required: false, label: "whether that amount is owed", meaning: "Whether the amount charged on beyond the stated balance is also debt (owed), so it counts in what is owed from the first cuota on, or only what the interest is worked out on (not_owed). Asked only when there is such an amount; nothing infers it.", needed_for: ["projection"] },
  "loan.annual_rate": { type: "rate", required: false, label: "the annual rate", meaning: "The loan's yearly interest rate, as a fraction (0.045 is 4.5%): the effective one, which a month's rate compounds to.", needed_for: ["minimum_cuota", "projection", "benchmark"] },
  "loan.life_insurance_factor": { type: "rate", required: false, label: "the life insurance factor", meaning: "A cuota's life insurance as a fraction of what is owed just before it: that balance, in the payments' currency at the cuota's day, times this factor is the cuota's life insurance (0.00005 is 0.005% each month).", needed_for: ["life_insurance"] },
  "loan.first_cuota_on": { type: "day", required: false, label: "the first cuota's day", meaning: "The day the first cuota that paid something was due; the schedule counts from its month." },
  "loan.current_balance": { type: "amount", unit: "loan", required: true, label: "the balance owed now", meaning: "What is owed after the last payment stated: where the payments have to arrive." },
  "loan.balance_on": { type: "day", required: false, label: "the day of the balance", meaning: "The day the balance owed was stated." },
  "loan.balance_after_cuota": { type: "count", required: false, label: "the cuota the balance follows", meaning: "The last cuota the balance counts, when it is not the last one paid by that day." },
  "down_payment.paid_on": { type: "day", required: true, label: "the day of the down payment", meaning: "The day the ledger opens with it." },
  "down_payment.amount": { type: "amount", unit: "payment", required: true, label: "the down payment", meaning: "What the person had paid into the property by the day the ledger opens." },
  "down_payment.paid_by": { type: "text", required: false, label: "how the down payment was paid", meaning: "The bank debits that paid it, once they are linked." },
  "cuota.number": { type: "count", required: true, label: "a cuota's number", meaning: "The lender's number for the cuota, one after another from the first." },
  "cuota.due_on": { type: "day", required: false, label: "a cuota's due day", meaning: "The day it was due." },
  "cuota.paid_on": { type: "day", required: true, label: "a cuota's payment day", meaning: "The day it was paid: the day its amounts are converted on." },
  "cuota.total": { type: "amount", unit: "payment", required: true, label: "a cuota's total", meaning: "What was charged; zero is a month of grace." },
  "cuota.principal": { type: "amount", unit: "payment", required: true, label: "a cuota's capital", meaning: "The scheduled part that lowers the debt." },
  "cuota.extra_principal": { type: "amount", unit: "payment", required: false, label: "a cuota's extra capital", meaning: "What was paid above the scheduled cuota and lowers the debt too; left out, none." },
  "cuota.interest": { type: "amount", unit: "payment", required: true, label: "a cuota's interest", meaning: "The part that is a cost of the debt." },
  "cuota.insurance_fire": { type: "amount", unit: "payment", required: true, label: "a cuota's fire insurance", meaning: "The property's insurance charged with the cuota." },
  "cuota.insurance_life": { type: "amount", unit: "payment", required: true, label: "a cuota's life insurance", meaning: "The debtor's insurance charged with the cuota." },
  "cuota.insurance_other": { type: "amount", unit: "payment", required: false, label: "a cuota's other insurance", meaning: "Any other insurance; the ledger has no column for it, so a cuota that has one is not written." },
  "cuota.default_interest": { type: "amount", unit: "payment", required: false, label: "a cuota's default interest", meaning: "The penalty of a late payment; not written, as above." },
  "cuota.collection_fee": { type: "amount", unit: "payment", required: false, label: "a cuota's collection fee", meaning: "The cost of collecting a late payment; not written, as above." },
  "cuota.unexplained": { type: "amount", unit: "payment", required: false, label: "what a cuota's parts leave out", meaning: "What the lender's own total has above the parts it lists." },
  "cuota.balance_after": { type: "amount", unit: "loan", required: false, label: "the balance after a cuota", meaning: "What was owed after it; worked out from the capital when the lender does not state it." },
  "prepayment.paid_on": { type: "day", required: true, label: "a prepayment's day", meaning: "The day it was paid." },
  "prepayment.amount": { type: "amount", unit: "payment", required: true, label: "a prepayment's amount", meaning: "What was paid, without the bank's own fee." },
  "prepayment.capital": { type: "amount", unit: "payment", required: false, label: "a prepayment's capital", meaning: "The part that lowered the debt." },
  "prepayment.capital_loan": { type: "amount", unit: "loan", required: false, label: "a prepayment's capital in the loan's currency", meaning: "The same capital, as the debt went down." },
  "prepayment.interest": { type: "amount", unit: "payment", required: false, label: "a prepayment's interest", meaning: "The interest accrued since the last cuota." },
  "prepayment.charge": { type: "amount", unit: "payment", required: false, label: "a prepayment's charge", meaning: "The lender's own charge for prepaying." },
  "prepayment.balance_after": { type: "amount", unit: "loan", required: true, label: "the balance after a prepayment", meaning: "What was owed after it; worked out when its capital is stated." },
} as const satisfies Record<string, FieldSpec>;

export type MortgageField = keyof typeof MORTGAGE_FIELDS;
export const MORTGAGE_FIELD_KEYS = Object.keys(MORTGAGE_FIELDS) as MortgageField[];

export function isMortgageField(key: string): key is MortgageField {
  return Object.hasOwn(MORTGAGE_FIELDS, key);
}

/** The figures only a loan with a variable payment has. */
const VARIABLE_FIGURES: readonly MortgageFigure[] = ["minimum_cuota"];

/** The figures a field is needed for in a loan of this payment type; with the type not stated, any it could need. */
export function figuresNeeding(field: MortgageField, paymentType: LoanPaymentType | null): readonly MortgageFigure[] {
  const all = (MORTGAGE_FIELDS[field] as FieldSpec).needed_for ?? [];
  return paymentType === "fixed" ? all.filter((f) => !VARIABLE_FIGURES.includes(f)) : all;
}

/** What a loan states that decides which other fields it has. */
export type LoanFieldBasis = { payment_type?: LoanPaymentType | null; grace_cuotas?: number | null; charged_outside_balance?: number | null };

/** The fields only another answer above 0 opens, and that answer: required of the loans that have them. */
const OPENED_BY: Partial<Record<MortgageField, "grace_cuotas" | "charged_outside_balance">> = {
  "loan.first_cuota_number": "grace_cuotas",
  "loan.outside_balance_owed": "charged_outside_balance",
};

/** Whether a loan has the field: one only a payment type has needs that type stated, and one another answer opens needs that answer. */
export function isFieldOfLoan(field: MortgageField, loan: LoanFieldBasis): boolean {
  const opener = OPENED_BY[field];
  if (opener) return (loan[opener] ?? 0) > 0;
  const only = (MORTGAGE_FIELDS[field] as FieldSpec).only_for;
  return only === undefined || only === loan.payment_type;
}

/** Whether a loan that has the field needs it. */
export function isRequiredField(field: MortgageField): boolean {
  return MORTGAGE_FIELDS[field].required || field in OPENED_BY;
}

/** The groups a loan has one of, and the ones it has a list of. */
const ONE_GROUPS = ["property", "loan", "down_payment"] as const;
const LIST_GROUPS = { cuota: "cuotas", prepayment: "prepayments" } as const;
type ListGroup = keyof typeof LIST_GROUPS;

type ValueOf<T extends FieldType> = T extends "month_day" | "count" | "whole" | "rate" | "amount" ? number : T extends "payment_type" ? LoanPaymentType : T extends "outside_answer" ? OutsideBalanceAnswer : string;
type FieldsOf<G extends string> = {
  [F in MortgageField as F extends `${G}.${infer N}` ? N : never]?: ValueOf<(typeof MORTGAGE_FIELDS)[F]["type"]>;
};

/** What a source states, by group; a field it does not state is left out, never null. */
export type MortgageFacts = {
  property?: FieldsOf<"property">;
  loan?: FieldsOf<"loan">;
  down_payment?: FieldsOf<"down_payment">;
  cuotas?: FieldsOf<"cuota">[];
  prepayments?: FieldsOf<"prepayment">[];
};

/** `always`: in everything the source sends; `when_stated`: only when its document has it. Any other field is one it never sends. */
export type MortgageFieldSupply = { always: readonly MortgageField[]; when_stated: readonly MortgageField[] };

const VALUE_SCHEMAS: Record<FieldType, z.ZodType> = {
  text: z.string().trim().min(1),
  day: z.iso.date(),
  month_day: z.number().int().min(1).max(31),
  count: z.number().int().positive(),
  whole: z.number().int().nonnegative(),
  currency: z.string().regex(/^[a-z]{2,5}$/),
  rate: z.number().min(0).lt(1),
  amount: z.number().nonnegative(),
  payment_type: z.enum(LOAN_PAYMENT_TYPES),
  outside_answer: z.enum(OUTSIDE_BALANCE_ANSWERS),
};

/** The schema of what a source with this supply sends: its fields and no other, the ones it always supplies present. */
export function mortgageFactsSchema(supply: MortgageFieldSupply): z.ZodType<MortgageFacts> {
  const both = supply.always.find((f) => supply.when_stated.includes(f));
  if (both) throw new Error(`mortgage fields: ${both} is supplied always and only when stated`);
  const group = (name: string) => {
    const shape: Record<string, z.ZodType> = {};
    for (const [fields, optional] of [[supply.always, false], [supply.when_stated, true]] as const) {
      for (const f of fields) {
        const [own, key] = f.split(".") as [string, string];
        if (own !== name) continue;
        const value = VALUE_SCHEMAS[MORTGAGE_FIELDS[f].type];
        shape[key] = optional ? value.optional() : value;
      }
    }
    return Object.keys(shape).length === 0 ? null : { schema: z.object(shape).strict(), required: supply.always.some((f) => f.startsWith(`${name}.`)) };
  };
  const shape: Record<string, z.ZodType> = {};
  for (const name of ONE_GROUPS) {
    const g = group(name);
    if (g) shape[name] = g.required ? g.schema : g.schema.optional();
  }
  // A list a source supplies is always there, and may be empty: a loan with no payment yet.
  for (const [name, list] of Object.entries(LIST_GROUPS)) {
    const g = group(name);
    if (g) shape[list] = g.required ? z.array(g.schema) : z.array(g.schema).optional();
  }
  return z.object(shape).strict() as unknown as z.ZodType<MortgageFacts>;
}

/** Whether `facts` state a field: of a list, whether every entry does (none when it is empty). */
export function statesMortgageField(facts: MortgageFacts, field: MortgageField): boolean {
  const [group, key] = field.split(".") as [string, string];
  if (group in LIST_GROUPS) {
    const rows = (facts[LIST_GROUPS[group as ListGroup]] ?? []) as Record<string, unknown>[];
    return rows.length > 0 && rows.every((r) => r[key] !== undefined);
  }
  return ((facts as Record<string, Record<string, unknown> | undefined>)[group] ?? {})[key] !== undefined;
}

/** Whether a field is one of a list (a cuota's, a prepayment's), so a loan can have none yet. */
export function isMortgageListField(field: MortgageField): boolean {
  return (field.split(".")[0] ?? "") in LIST_GROUPS;
}

/** A cuota with every part the ledger stores. */
export type StatedCuota = NonNullable<MortgageFacts["cuotas"]>[number] & {
  number: number;
  paid_on: string;
  total: number;
  principal: number;
  interest: number;
  insurance_fire: number;
  insurance_life: number;
};
