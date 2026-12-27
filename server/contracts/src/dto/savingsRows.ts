import type { IncomeKind } from "./flows.js";

/**
 * What a row of a savings account can be, as a person picks it: one list for the add form, the row edit and
 * the server's check. Stored as `movements.flow_kind`, plus the part of a credit (`movement_interest_parts`).
 */
const FIELDS = {
  deposit: { flow_kind: "deposit", interest_part: null, side: "in" },
  withdrawal: { flow_kind: "withdrawal", interest_part: null, side: "out" },
  interest: { flow_kind: "savings_earnings", interest_part: "interest", side: "in" },
  inflation_adjustment: { flow_kind: "savings_earnings", interest_part: "inflation_adjustment", side: "in" },
  cash_fee: { flow_kind: "cash_fee", interest_part: null, side: "out" },
  opening_balance: { flow_kind: "opening_balance", interest_part: null, side: "in" },
} as const;

export type SavingsRowKind = keyof typeof FIELDS;
export const SAVINGS_ROW_KINDS = Object.keys(FIELDS) as [SavingsRowKind, ...SavingsRowKind[]];

/** The stored fields of a kind, and whether it brings money in or takes it out. */
export function savingsRowKindFields(kind: SavingsRowKind): (typeof FIELDS)[SavingsRowKind] {
  return FIELDS[kind];
}

/** The kinds a row of this signed amount can have. */
export function savingsRowKindsForAmount(amount: number): SavingsRowKind[] {
  return SAVINGS_ROW_KINDS.filter((k) => (FIELDS[k].side === "in" ? amount > 0 : amount < 0));
}

/** The kind the stored fields say; null when they say none (a row from before kinds were stored, or a credit with no part). */
export function savingsRowKindOf(flowKind: string | null, interestPart: string | null): SavingsRowKind | null {
  return SAVINGS_ROW_KINDS.find((k) => FIELDS[k].flow_kind === flowKind && FIELDS[k].interest_part === interestPart) ?? null;
}

/**
 * Who paid a deposit in: a debit of the person's own linked to it, the tax office, someone else (a person said so),
 * or nothing on file says.
 */
export type SavingsDepositFunding = "own_debit" | "tax_refund" | "outside" | "unknown";

/** A row of the account itself, not a transfer with another account. */
export type SavingsLedgerRow = {
  movement_id: number;
  occurred_on: string;
  /** Signed in `currency`. */
  amount: number;
  currency: string;
  note: string | null;
  kind: SavingsRowKind | null;
  /** Null on a row that is no deposit. */
  funding: SavingsDepositFunding | null;
  /** What a person said of a deposit someone else paid in: its income kind (null: unclassified), or a refund of spending. */
  outside: { income_kind: IncomeKind | null; refund: boolean } | null;
};

/** `GET /api/accounts/:id/savings-rows`, each list newest first. */
export type SavingsRowsResponse = {
  /** The rows nothing on file classifies: a person says what each is. */
  unclassified: SavingsLedgerRow[];
  classified: SavingsLedgerRow[];
};
