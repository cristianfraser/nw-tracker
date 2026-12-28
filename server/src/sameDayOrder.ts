/**
 * The order of the movements of one day: what their documents state, never which was written first (an id says
 * only that, and differs with the order the documents were read in). Two orders end in the same stated facts
 * ({@link compareStated}: the rows of a stated time, by it; then the rest, money in before money out and the
 * larger first, by their accounts and what describes them; the id only between rows that state nothing different):
 *
 * - a list or a ledger ({@link sameDayRank}) puts the bank's own lines first, as its cartola lists them. A transfer
 *   has a line on each of its two accounts, so its place in an account's own ledger is asked for that account;
 * - a lot walk or a tax builder ({@link statedMovementOrder}) leaves the cartola's order out: it prints some days
 *   newest first and lists one account only, while a purchase and the sale that spends it may be on two documents.
 *   No figure breaks a tie by the id, or the same documents read in another order would give another cost, gain or
 *   purchase date. Shares held before the first document (`opening_units`, no pesos, no time) come after the
 *   purchases of the day they sit on.
 *
 * Never a note.
 */
import { db } from "./db.js";
import { dbStateMemo } from "./dbStateMemo.js";

type StatedFacts = {
  id: number;
  /** A document's own time, or the exchange's on a coin's trade: ISO of one zone, so its text sorts as its instants do. */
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
  document_key: string;
};

type Side = StatedFacts & { account_id: number | null; period: string | null; position: number | null };

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** A row that states the thing before one that does not. */
const statedFirst = <T>(a: T | null, b: T | null, compare: (a: T, b: T) => number): number =>
  a == null || b == null ? Number(a == null) - Number(b == null) : compare(a, b);

function compareStated(a: StatedFacts, b: StatedFacts): number {
  return (
    statedFirst(a.occurred_at, b.occurred_at, byText) ||
    b.signed_minor - a.signed_minor ||
    byText(a.currency, b.currency) ||
    byText(a.from_key, b.from_key) ||
    byText(a.to_key, b.to_key) ||
    byText(a.flow_kind, b.flow_kind) ||
    b.units - a.units ||
    byText(a.counter_currency, b.counter_currency) ||
    b.counter_minor - a.counter_minor ||
    b.counter_units - a.counter_units ||
    byText(a.description, b.description) ||
    byText(a.document_key, b.document_key) ||
    a.id - b.id
  );
}

/** The lines of a cartola in its own order, before the rows none lists. */
const compareSides = (a: Side, b: Side): number =>
  statedFirst(a.position, b.position, () => 0) ||
  statedFirst(a.period, b.period, byText) ||
  statedFirst(a.position, b.position, (x, y) => x - y) ||
  compareStated(a, b);

/** The columns of {@link StatedFacts} but the signed amount, over {@link STATED_FROM}. */
const STATED_COLUMNS = `m.id, COALESCE(t.occurred_at, c.created_at) AS occurred_at, m.currency,
  COALESCE(fa.import_key, fa.name, '') AS from_key, COALESCE(ta.import_key, ta.name, oa.import_key, oa.name, '') AS to_key,
  COALESCE(m.flow_kind, '') AS flow_kind, COALESCE(m.units_delta, 0) AS units,
  COALESCE(m.counter_currency, '') AS counter_currency, COALESCE(m.counter_amount_minor, 0) AS counter_minor, COALESCE(m.counter_units_delta, 0) AS counter_units,
  COALESCE(e.stated_description, '') AS description, COALESCE(e.document_key, '') AS document_key`;
const STATED_FROM = `movements m
  LEFT JOIN flow_evidence e ON e.source_table = 'movements' AND e.source_row_id = m.id
  LEFT JOIN movement_event_times t ON t.movement_id = m.id
  LEFT JOIN crypto_trade_details c ON c.movement_id = m.id
  LEFT JOIN accounts oa ON oa.id = m.account_id LEFT JOIN accounts fa ON fa.id = m.from_account_id LEFT JOIN accounts ta ON ta.id = m.to_account_id`;

/**
 * Every movement as each of its accounts lists it, and once for a list of several accounts (`account_id` null),
 * where a transfer stands at the line its evidence is.
 */
function readSides(): Side[] {
  const facts = "currency, from_key, to_key, flow_kind, units, counter_currency, counter_minor, counter_units, description, document_key";
  /** What an account's own ledger lists: the line the evidence is, or the one a merged transfer kept of that side. */
  const listed = (leg: "f" | "t", kept: "out" | "in") =>
    `IIF(line_account = ${leg}, COALESCE(period, ${kept}_listed_period), ${kept}_listed_period), IIF(line_account = ${leg}, COALESCE(position, ${kept}_listed_position), ${kept}_listed_position)`;
  return db
    .prepare(
      `WITH m AS (
         SELECT ${STATED_COLUMNS}, m.from_account_id AS f, m.to_account_id AS t, m.amount_minor,
                e.stated_period AS period, e.stated_position AS position,
                COALESCE(m.account_id, IIF(e.stated_amount_minor < 0, m.from_account_id, m.to_account_id)) AS line_account,
                g.out_listed_period, g.out_listed_position, g.in_listed_period, g.in_listed_position
         FROM ${STATED_FROM}
         LEFT JOIN movement_mirror_merges g ON g.transfer_movement_id = m.id)
       SELECT id, NULL AS account_id, period, position, occurred_at, amount_minor AS signed_minor, ${facts} FROM m
       UNION ALL
       SELECT id, f, ${listed("f", "out")}, occurred_at, -amount_minor, ${facts} FROM m WHERE f IS NOT NULL
       UNION ALL
       SELECT id, t, ${listed("t", "in")}, occurred_at, amount_minor, ${facts} FROM m WHERE t IS NOT NULL`
    )
    .all() as Side[];
}

const sideKey = (movementId: number, accountId: number | null): string => `${movementId}|${accountId ?? ""}`;

const ranks = (): Map<string, number> =>
  dbStateMemo("same_day_ranks", 0, () => new Map(readSides().sort(compareSides).map((s, i) => [sideKey(s.id, s.account_id), i])));

/** Where a movement stands among those of its day, the first of the day lowest: in the ledger of `accountId`, or in a list of several accounts. */
export function sameDayRank(movementId: number, accountId?: number): number {
  const all = ranks();
  const rank = (accountId === undefined ? undefined : all.get(sideKey(movementId, accountId))) ?? all.get(sideKey(movementId, null));
  if (rank === undefined) throw new Error(`movement ${movementId}: not on file, so it has no place in its day`);
  return rank;
}

/** Compares two movements of one day, the first of the day first. */
export const compareSameDay = (a: number, b: number, accountId?: number): number => sameDayRank(a, accountId) - sameDayRank(b, accountId);

/** Compares the keys of two flow events of one day (`<letter>:<movement id>`, with what tells the events of one movement apart after it). */
export function compareEventKeys(a: string, b: string): number {
  const movementOf = (key: string): number => {
    const id = Number(key.split(":")[1]);
    if (!Number.isInteger(id)) throw new Error(`flow event key «${key}» names no movement`);
    return id;
  };
  return compareSameDay(movementOf(a), movementOf(b)) || byText(a, b);
}

/**
 * Compares two movements of one day by id for a lot walk or a tax builder. It reads each one's facts once, and not
 * the whole ledger as {@link sameDayRank} does, since an import asks between two writes: make one per sort.
 */
export function statedMovementOrder(): (a: number, b: number) => number {
  const facts = db.prepare(`SELECT ${STATED_COLUMNS}, m.amount_minor AS signed_minor FROM ${STATED_FROM} WHERE m.id = ?`);
  const read = new Map<number, StatedFacts>();
  const factsOf = (id: number): StatedFacts => {
    let f = read.get(id);
    if (!f) {
      f = facts.get(id) as StatedFacts | undefined;
      if (!f) throw new Error(`movement ${id} is not on file: its place in its day cannot be told`);
      read.set(id, f);
    }
    return f;
  };
  return (a, b) => (a === b ? 0 : compareStated(factsOf(a), factsOf(b)));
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
