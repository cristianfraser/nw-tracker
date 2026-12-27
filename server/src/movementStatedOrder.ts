/**
 * The order of one day's movements, from what their documents state. A movement's id is the order its
 * document arrived in, so no lot walk, tax builder or list may break a tie by it: the same documents
 * read in another order would give another cost, gain or purchase date.
 *
 * Within a day: the ones with a stated time (`movement_event_times`, or the exchange's own on a coin's trade) first, by it; then by what the
 * row says — kind, accounts (their `import_key`, which the document decides), currency, amount,
 * counter leg, units. Two rows equal in all of that are the same to every figure, and only they fall to the id.
 */
import { db } from "./db.js";

const factsStmt = db.prepare(
  `SELECT COALESCE(t.occurred_at, c.created_at) AS stated_at, COALESCE(m.flow_kind, '') AS flow_kind,
          COALESCE(s.import_key, '') AS own, COALESCE(f.import_key, '') AS from_key, COALESCE(d.import_key, '') AS to_key,
          m.currency, m.amount_minor, COALESCE(m.counter_currency, '') AS counter_currency, COALESCE(m.counter_amount_minor, 0) AS counter_amount_minor,
          COALESCE(m.units_delta, 0) AS units_delta, COALESCE(m.counter_units_delta, 0) AS counter_units_delta
     FROM movements m
     LEFT JOIN movement_event_times t ON t.movement_id = m.id
     LEFT JOIN crypto_trade_details c ON c.movement_id = m.id
     LEFT JOIN accounts s ON s.id = m.account_id
     LEFT JOIN accounts f ON f.id = m.from_account_id
     LEFT JOIN accounts d ON d.id = m.to_account_id
    WHERE m.id = ?`
);

type StatedFacts = {
  stated_at: string | null;
  flow_kind: string;
  own: string;
  from_key: string;
  to_key: string;
  currency: string;
  amount_minor: number;
  counter_currency: string;
  counter_amount_minor: number;
  units_delta: number;
  counter_units_delta: number;
};

const STATED_KEYS = [
  "flow_kind", "own", "from_key", "to_key", "currency", "amount_minor", "counter_currency", "counter_amount_minor", "units_delta", "counter_units_delta",
] as const satisfies readonly (keyof StatedFacts)[];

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
  return (a, b) => {
    if (a === b) return 0;
    const x = factsOf(a);
    const y = factsOf(b);
    if ((x.stated_at == null) !== (y.stated_at == null)) return x.stated_at == null ? 1 : -1;
    const time = Date.parse(x.stated_at ?? "1970-01-01") - Date.parse(y.stated_at ?? "1970-01-01");
    if (time !== 0) return time;
    for (const key of STATED_KEYS) {
      const p = x[key];
      const q = y[key];
      if (p !== q) return p < q ? -1 : 1;
    }
    return a - b;
  };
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
