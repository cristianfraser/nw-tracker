/**
 * The readings of a lender (`mortgage_lender_readings`): the ones that wait for the ledger to take them,
 * the ones it was written from (`applied_at`), kept so it can be written again, and what
 * all the documents of a credit state in the terms of the mortgage field set: the readings, the
 * receipts and the prepayment simulations. Written and applied by `mortgageLenderReadings.ts`.
 */
import {
  MORTGAGE_FIELDS,
  MORTGAGE_FIELD_KEYS,
  isFieldOfLoan,
  isMortgageListField,
  isRequiredField,
  mortgageFactsOf,
  mortgageFactsOfLoanFacts,
  mortgageLenderStatementKind,
  mortgageLoanFactsKind,
  statesMortgageField,
  type MortgageFacts,
  type MortgageField,
  type MortgageLenderStatementPayload,
  type MortgageLoanFactsPayload,
} from "nw-tracker-contracts";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { db } from "./db.js";
import { DEPTO_PAYMENT_CURRENCY as MORTGAGE_RECEIPT_CURRENCY } from "./deptoDividendosLedger.js";
import { fromMinorIn } from "./displayUnits.js";

/**
 * One reading, of either kind, in the shape the ledger's writer takes: a `mortgage.loan_facts` of any
 * lender is put in the portal statement's, with the currencies it states and the balances it gives after a cuota.
 */
export type LenderReading = {
  payload: MortgageLenderStatementPayload;
  facts: MortgageFacts;
  currencies: { loan: string; payment: string };
  /** The day its balance is of. */
  balanceOn: string;
  balanceAfter: ReadonlyMap<number, number>;
};
export type WaitingLenderReading = LenderReading & { id: number };

export const READING_KINDS = ["mortgage.lender_statement", "mortgage.loan_facts"] as const;
export type ReadingKind = (typeof READING_KINDS)[number];

const need = <T>(value: T | undefined, what: string): T => {
  if (value === undefined) throw new Error(`mortgage reading: no ${what}, which its kind always states`);
  return value;
};

/** The portal statement's shape of a reading stated in the field set. */
function payloadOfFacts(p: MortgageLoanFactsPayload, facts: MortgageFacts): MortgageLenderStatementPayload {
  const loan = facts.loan ?? {};
  return {
    lender: p.lender, credit_number: p.credit_number, read_at: p.read_at, pending: [],
    credit: {
      balance_uf: need(loan.current_balance, "balance"), original_debt_uf: loan.original_principal ?? null, granted_on: loan.starts_on ?? null,
      total_cuotas: loan.term_cuotas ?? null, last_paid_cuota: loan.balance_after_cuota ?? null, last_paid_on: null, last_paid_pesos: null,
    },
    history: (facts.cuotas ?? []).map((c) => {
      const paidOn = need(c.paid_on, "payment day");
      return {
        cuota: need(c.number, "cuota number"), due_on: c.due_on ?? paidOn, status: "paid", paid_on: paidOn,
        amortization_pesos: need(c.principal, "capital"), extra_amortization_pesos: c.extra_principal ?? 0, interest_pesos: need(c.interest, "interest"),
        default_interest_pesos: c.default_interest ?? 0, collection_fee_pesos: c.collection_fee ?? 0, total_pesos: need(c.total, "total"),
        ...(c.unexplained ? { unexplained_pesos: c.unexplained } : {}),
        insurance: {
          fire_uf: null, life_uf: null, other_uf: null,
          fire_pesos: need(c.insurance_fire, "fire insurance"), life_pesos: need(c.insurance_life, "life insurance"), other_pesos: c.insurance_other ?? 0,
        },
      };
    }),
  };
}

export function readingOfStatement(payload: MortgageLenderStatementPayload): LenderReading {
  return readingOf(payload, mortgageFactsOf("mortgage.lender_statement", payload));
}

export function readingOfLoanFacts(p: MortgageLoanFactsPayload): LenderReading {
  const facts = mortgageFactsOfLoanFacts(p);
  return readingOf(payloadOfFacts(p, facts), facts);
}

function readingOf(payload: MortgageLenderStatementPayload, facts: MortgageFacts): LenderReading {
  const { loan } = facts;
  return {
    payload, facts,
    currencies: { loan: need(loan?.currency, "loan currency"), payment: need(loan?.payment_currency, "payment currency") },
    balanceOn: need(loan?.balance_on, "balance day"),
    balanceAfter: new Map((facts.cuotas ?? []).flatMap((c) => (c.balance_after === undefined ? [] : [[need(c.number, "cuota number"), c.balance_after] as const]))),
  };
}

/** The waiting readings of a lender (of one credit of it), oldest first. */
export const waitingLenderReadings = (lender: string, creditNumber: string | null = null): WaitingLenderReading[] => readingsOnFile(lender, creditNumber, false);

/** The readings of a credit the ledger was written from, oldest first. */
export const appliedLenderReadings = (lender: string, creditNumber: string): WaitingLenderReading[] => readingsOnFile(lender, creditNumber, true);

function readingsOnFile(lender: string, creditNumber: string | null, applied: boolean): WaitingLenderReading[] {
  const rows = db
    .prepare(`SELECT id, kind, payload_json FROM mortgage_lender_readings WHERE lender = @lender AND (@credit IS NULL OR credit_number = @credit) AND (applied_at IS NOT NULL) = @applied`)
    .all({ lender, credit: creditNumber, applied: applied ? 1 : 0 }) as { id: number; kind: ReadingKind; payload_json: string }[];
  return rows
    .map((r) => {
      const where = `mortgage_lender_readings ${r.id}`;
      const reading =
        r.kind === "mortgage.loan_facts"
          ? readingOfLoanFacts(parseJsonWith(mortgageLoanFactsKind.payload, r.payload_json, where))
          : readingOfStatement(parseJsonWith(mortgageLenderStatementKind.payload, r.payload_json, where));
      return { id: r.id, ...reading };
    })
    .sort((a, b) => Date.parse(a.payload.read_at) - Date.parse(b.payload.read_at));
}

/** What the documents of one credit state together: each field by the newest that has it, the cuotas of every reading once. */
export function factsOfCredit(lender: string, creditNumber: string): MortgageFacts {
  const readings = waitingLenderReadings(lender, creditNumber).map((r) => r.facts);
  const simulated = db
    .prepare(`SELECT loan_currency, payment_currency, original_loan_minor FROM mortgage_prepayment_simulations WHERE lender = ? AND credit_number = ? ORDER BY quoted_on, id`)
    .all(lender, creditNumber) as { loan_currency: string; payment_currency: string; original_loan_minor: number }[];
  const receipt = db
    .prepare(`SELECT 1 FROM mortgage_payment_receipts WHERE lender = ? AND credit_number = ? LIMIT 1`)
    .get(lender, creditNumber);
  const mailed = [
    ...simulated.map((s) =>
      mortgageFactsOf("mortgage.prepayment_simulation", {
        lender, credit_number: creditNumber, loan_currency: s.loan_currency, payment_currency: s.payment_currency, original_loan: fromMinorIn(s.original_loan_minor, s.loan_currency),
      })
    ),
    // A receipt says a cuota was paid and not how it splits: of the loan it states the currency it was charged in.
    ...(receipt ? [{ loan: { lender, credit_number: creditNumber, payment_currency: MORTGAGE_RECEIPT_CURRENCY } } as MortgageFacts] : []),
  ];
  const cuotas = new Map(readings.flatMap((f) => (f.cuotas ?? []).map((c) => [c.number, c] as const)));
  const together = <G extends "property" | "loan" | "down_payment">(group: G) =>
    Object.assign({}, ...[...mailed, ...readings].map((f) => f[group] ?? {})) as NonNullable<MortgageFacts[G]>;
  return {
    property: together("property"),
    loan: together("loan"),
    down_payment: together("down_payment"),
    prepayments: readings.flatMap((f) => (f.prepayments ? [f.prepayments] : [])).at(-1) ?? [],
    cuotas: [...cuotas.values()].sort((a, b) => (a.number ?? 0) - (b.number ?? 0)),
  };
}

/** The required fields `facts` leave for a person: a payment's only while some payment lacks them. */
export function missingRequiredFields(facts: MortgageFacts): MortgageField[] {
  return MORTGAGE_FIELD_KEYS.filter((f) => {
    if (!isRequiredField(f) || !isFieldOfLoan(f, facts.loan ?? {}) || statesMortgageField(facts, f)) return false;
    return !isMortgageListField(f) || ((f.startsWith("cuota.") ? facts.cuotas : facts.prepayments) ?? []).length > 0;
  });
}

/** The names of fields, for a message. */
export function fieldNames(fields: readonly MortgageField[]): string {
  return fields.map((f) => MORTGAGE_FIELDS[f].label).join(", ");
}
