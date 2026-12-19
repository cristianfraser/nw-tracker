/**
 * What differs between the slice families, free of the database (the worker reads it too): the
 * table a family's reads come from (an evidence ref is `<table>:<id>`), its broker, its opening figure.
 */
import type { Broker, ConditionSlice } from "./slice.js";

export const SLICE_READ_TABLES = {
  "broker-holding:": "broker_holding_reads",
  "broker-balance:": "broker_balance_reads",
  "bank-balance:": "bank_account_balance_snapshots",
  "bank-cupo:": "cc_bank_cupo_snapshots",
} as const satisfies Record<ConditionSlice["family"], string>;

/** The table a slice's reads come from. */
export function readTable(slice: Pick<ConditionSlice, "family">): string {
  return SLICE_READ_TABLES[slice.family];
}

/** The slice's broker, when its family is a broker's. */
export function sliceBroker(slice: ConditionSlice): Broker | null {
  return slice.family === "broker-holding:" || slice.family === "broker-balance:" ? slice.broker : null;
}

/** The figure the window opens with: shares for a holding, cash otherwise. */
export function sliceOpening(slice: ConditionSlice): number {
  return slice.family === "broker-holding:" ? slice.opening_units : slice.opening_cash;
}
