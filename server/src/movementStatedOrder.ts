/**
 * The order of one day's movements in a lot walk or a tax builder, from what their documents state. A movement's id
 * is the order its document arrived in, so no figure breaks a tie by it: the same documents read in another order
 * would give another cost, gain or purchase date.
 *
 * Within a day: what was held before the first document, the oldest there is; then the ones with a stated time
 * (`movement_event_times`, or the exchange's own on a coin's trade), by it, since a time orders only the rows that have
 * one; then the rest by what the row says ({@link STATED_KEYS}), the larger amount first.
 * Never a note. Two rows equal in all of that are the same to every figure, and only they fall to the id.
 *
 * It is not the order of a list: a statement's own line order (a cartola prints some days newest first, and lists one
 * account only) is left out here, because a purchase and the sale that spends it may be on two documents.
 */
import { db } from "./db.js";
import { FLOW_KIND_OPENING_BALANCE, FLOW_KIND_OPENING_UNITS } from "./movementFlowType.js";

const factsStmt = db.prepare(
  `SELECT COALESCE(t.occurred_at, c.created_at) AS occurred_at, m.amount_minor AS signed_minor, m.currency,
          COALESCE(fa.import_key, fa.name, '') AS from_key, COALESCE(ta.import_key, ta.name, oa.import_key, oa.name, '') AS to_key,
          COALESCE(m.flow_kind, '') AS flow_kind, COALESCE(m.units_delta, 0) AS units,
          COALESCE(m.counter_currency, '') AS counter_currency, COALESCE(m.counter_amount_minor, 0) AS counter_minor, COALESCE(m.counter_units_delta, 0) AS counter_units,
          COALESCE(e.stated_description, '') AS description
     FROM movements m
     LEFT JOIN flow_evidence e ON e.source_table = 'movements' AND e.source_row_id = m.id
     LEFT JOIN movement_event_times t ON t.movement_id = m.id
     LEFT JOIN crypto_trade_details c ON c.movement_id = m.id
     LEFT JOIN accounts oa ON oa.id = m.account_id
     LEFT JOIN accounts fa ON fa.id = m.from_account_id
     LEFT JOIN accounts ta ON ta.id = m.to_account_id
    WHERE m.id = ?`
);

type StatedFacts = {
  occurred_at: string | null;
  signed_minor: number;
  currency: string;
  from_key: string;
  to_key: string;
  flow_kind: string;
  units: number;
  counter_currency: string;
  counter_minor: number;
  counter_units: number;
  description: string;
};

/** What decides after the time, in this order: numbers the larger first, text by code unit. */
const STATED_KEYS = [
  "signed_minor", "currency", "from_key", "to_key", "flow_kind", "units", "counter_currency", "counter_minor", "counter_units", "description",
] as const satisfies readonly (keyof StatedFacts)[];

const isOpening = (f: StatedFacts): boolean => f.flow_kind === FLOW_KIND_OPENING_UNITS || f.flow_kind === FLOW_KIND_OPENING_BALANCE;

/** ISO text of one zone sorts as its instants do, and an unreadable one cannot pass for a tie. */
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function compareFacts(a: StatedFacts, b: StatedFacts): number {
  if (isOpening(a) !== isOpening(b)) return isOpening(a) ? -1 : 1;
  if (a.occurred_at == null || b.occurred_at == null) {
    if (a.occurred_at !== b.occurred_at) return a.occurred_at == null ? 1 : -1;
  } else {
    const time = byText(a.occurred_at, b.occurred_at);
    if (time !== 0) return time;
  }
  for (const key of STATED_KEYS) {
    const [p, q] = [a[key], b[key]];
    const order = typeof p === "number" && typeof q === "number" ? q - p : byText(String(p), String(q));
    if (order !== 0) return order;
  }
  return 0;
}

/**
 * Compares two movements of one day by id, reading each one's facts once: make one per sort. Both must be on file.
 */
export function statedMovementOrder(): (a: number, b: number) => number {
  const read = new Map<number, StatedFacts>();
  const factsOf = (id: number): StatedFacts => {
    let f = read.get(id);
    if (!f) {
      f = factsStmt.get(id) as StatedFacts | undefined;
      if (!f) throw new Error(`movement ${id} is not on file: its place in its day cannot be told`);
      read.set(id, f);
    }
    return f;
  };
  return (a, b) => (a === b ? 0 : compareFacts(factsOf(a), factsOf(b)) || a - b);
}

/** The rows oldest first, each day in {@link statedMovementOrder}. */
export function inStatedOrder<T extends { id: number; occurred_on: string }>(rows: readonly T[]): T[] {
  const order = statedMovementOrder();
  return [...rows].sort((a, b) => a.occurred_on.localeCompare(b.occurred_on) || order(a.id, b.id));
}

/** Compares lines by their day, then by the movement each one names. */
export function byDayAsStated(): (a: { date: string; movementId: number }, b: { date: string; movementId: number }) => number {
  const order = statedMovementOrder();
  return (a, b) => a.date.localeCompare(b.date) || order(a.movementId, b.movementId);
}
