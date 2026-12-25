/**
 * The mortgage sources in the terms of the field set (`mortgageFields.ts`): for each ingest kind,
 * which fields it supplies and what one of its payloads states. The kinds keep their own wire format;
 * a payload is read through {@link mortgageFactsOf}, which holds it to the declaration, so a reader
 * that stops stating a field it declares fails there and not in the ledger. A new lender's reader
 * sends `mortgage.loan_facts`, whose envelope carries its declaration.
 */
import { chileDayOf } from "./formats/dates.js";
import type { MortgageLenderStatementPayload } from "./kinds/mortgageLenderStatement.js";
import type { MortgageLoanFactsPayload } from "./kinds/mortgageLoanFacts.js";
import type { MortgagePaymentReceiptPayload } from "./kinds/mortgagePaymentReceipt.js";
import type { MortgagePrepaymentSimulationPayload } from "./kinds/mortgagePrepaymentSimulation.js";
import { mortgageFactsSchema, type MortgageFacts, type MortgageFieldSupply } from "./mortgageFields.js";

type Source<P> = { supply: MortgageFieldSupply; facts: (payload: P) => MortgageFacts };

/** The entries that have a value: a field a document leaves out is left out, never null. */
function stated<T extends Record<string, unknown>>(values: T): { [K in keyof T]?: NonNullable<T[K]> } {
  return Object.fromEntries(Object.entries(values).filter(([, v]) => v != null)) as { [K in keyof T]?: NonNullable<T[K]> };
}

const LENDER_CREDIT = ["loan.lender", "loan.credit_number"] as const;

/** A lender's portal that states its debt in UF and its cuotas in pesos (MetLife's). */
const lenderStatement: Source<MortgageLenderStatementPayload> = {
  supply: {
    always: [
      ...LENDER_CREDIT, "loan.currency", "loan.payment_currency", "loan.current_balance", "loan.balance_on",
      "cuota.number", "cuota.due_on", "cuota.paid_on", "cuota.total", "cuota.principal", "cuota.interest", "cuota.insurance_fire", "cuota.insurance_life",
    ],
    when_stated: [
      "loan.original_principal", "loan.starts_on", "loan.term_cuotas", "loan.balance_after_cuota",
      "cuota.extra_principal", "cuota.insurance_other", "cuota.default_interest", "cuota.collection_fee", "cuota.unexplained",
    ],
  },
  facts: (p) => ({
    loan: stated({
      lender: p.lender,
      credit_number: p.credit_number,
      currency: "uf",
      payment_currency: "clp",
      original_principal: p.credit.original_debt_uf,
      starts_on: p.credit.granted_on,
      term_cuotas: p.credit.total_cuotas,
      current_balance: p.credit.balance_uf,
      balance_on: chileDayOf(new Date(p.read_at)),
      balance_after_cuota: p.credit.last_paid_cuota,
    }),
    cuotas: p.history
      .filter((h) => h.status === "paid")
      .map((h) =>
        stated({
          number: h.cuota,
          due_on: h.due_on,
          paid_on: h.paid_on,
          total: h.total_pesos,
          principal: h.amortization_pesos,
          extra_principal: h.extra_amortization_pesos,
          interest: h.interest_pesos,
          insurance_fire: h.insurance.fire_pesos,
          insurance_life: h.insurance.life_pesos,
          insurance_other: h.insurance.other_pesos,
          default_interest: h.default_interest_pesos,
          collection_fee: h.collection_fee_pesos,
          unexplained: h.unexplained_pesos,
        })
      ),
  }),
};

/** A receipt states that a cuota was paid, and nothing of how it splits. */
const paymentReceipt: Source<MortgagePaymentReceiptPayload> = {
  supply: { always: [...LENDER_CREDIT, "loan.payment_currency", "cuota.due_on", "cuota.paid_on", "cuota.total"], when_stated: [] },
  facts: (p) => ({
    loan: { lender: p.lender, credit_number: p.credit_number, payment_currency: "clp" },
    cuotas: [{ due_on: p.due_on, paid_on: p.paid_on, total: p.amount_clp }],
  }),
};

/** A simulation is no payment, so it supplies no prepayment: only what it says of the loan. */
const prepaymentSimulation: Source<Pick<MortgagePrepaymentSimulationPayload, "lender" | "credit_number" | "loan_currency" | "payment_currency" | "original_loan">> = {
  supply: { always: [...LENDER_CREDIT, "loan.currency", "loan.payment_currency", "loan.original_principal"], when_stated: [] },
  facts: (p) => ({
    loan: { lender: p.lender, credit_number: p.credit_number, currency: p.loan_currency, payment_currency: p.payment_currency, original_principal: p.original_loan },
  }),
};

export const MORTGAGE_SOURCES = {
  "mortgage.lender_statement": lenderStatement,
  "mortgage.payment_receipt": paymentReceipt,
  "mortgage.prepayment_simulation": prepaymentSimulation,
} as const;

type SourcePayload<K extends keyof typeof MORTGAGE_SOURCES> = Parameters<(typeof MORTGAGE_SOURCES)[K]["facts"]>[0];

/** What a payload states, held to its kind's declaration; throws when it states less or more. */
export function mortgageFactsOf<K extends keyof typeof MORTGAGE_SOURCES>(kind: K, payload: SourcePayload<K>): MortgageFacts {
  const source = MORTGAGE_SOURCES[kind] as unknown as Source<SourcePayload<K>>;
  return mortgageFactsSchema(source.supply).parse(source.facts(payload));
}

/** What a `mortgage.loan_facts` payload states: its schema already held it to its own declaration. */
export function mortgageFactsOfLoanFacts(p: MortgageLoanFactsPayload): MortgageFacts {
  return { ...p.facts, loan: { ...p.facts.loan, lender: p.lender, credit_number: p.credit_number } };
}
