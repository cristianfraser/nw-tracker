/** Server `bookLedgerEditSchemaForAccount` on the account summary / detail bundle. */
export type BookLedgerEditSchema = {
  valuations: true;
  movements: { units_delta: "optional"; interest_parts: boolean };
};

/** Server `movementCreateSchemaForAccount` on the account summary / detail bundle. */
export type MovementCreateSchema = {
  ledger: "movements";
  units_delta: "required" | "optional";
  unit_label: string;
  brokerage_flow_kinds?: readonly string[];
  units_required_for_flow_kinds?: readonly string[];
  /** A cash ledger's currency (`accounts.cash_currency`): what its own amounts are typed in. */
  cash_currency?: string;
};
