/**
 * The order of the home «Últimos movimientos» (`latestMovements.ts`): a feed of what reached the
 * app, newest first seen on top. A row's own date stays its date everywhere (ledgers, expenses, this
 * list's label); only the order here follows arrival, so a movement recorded today for a week ago
 * shows on top.
 *
 * - **First seen.** A row arrives with its write stamp (`flow_first_seen`): the later
 *   `first_seen_at` is on top, and inside one instant the later write (`first_seen_seq`: a
 *   listing's printed order, newest first). Nothing else moves a stamped row — not the run that
 *   wrote it, not its day, not a time a document states — so a row never changes place once listed.
 * - Rows written before the stamps existed (migration 367) follow every stamped row, by day.
 *
 * The row's id order breaks the last tie, outside.
 */
import type { FlowCcExpenseLineRow } from "./expenseLineTypes.js";

/** What a row is, for its write stamp and flow. */
export type LatestRowRef =
  | { kind: "line"; line: FlowCcExpenseLineRow }
  | { kind: "movement"; movementId: number; accountId: number }
  | { kind: "none" };

/** When the app first wrote a row (`flow_first_seen`). */
export type LatestWriteStamp = { atMs: number; seq: number };

/** The rows' write stamps and flows, from the database (`latestMovementTimes.ts`) or a test. */
export type LatestRowSources = {
  stamps: (refs: readonly LatestRowRef[]) => (LatestWriteStamp | null)[];
  /** Each row's flow (its arrival key), null when it has none. */
  flows: (refs: readonly LatestRowRef[]) => (number | null)[];
};

/** A row's place: stamped rows by first seen, then write order; the rest by day. */
export type LatestRowOrderKey = { stamped: true; atMs: number; seq: number } | { stamped: false; on: string };

/** Newest first (a row's id order breaks the last tie, outside). */
export function compareLatestRowOrderKeys(a: LatestRowOrderKey, b: LatestRowOrderKey): number {
  if (a.stamped && b.stamped) return b.atMs - a.atMs || b.seq - a.seq;
  if (a.stamped) return -1;
  if (b.stamped) return 1;
  return b.on.localeCompare(a.on);
}
