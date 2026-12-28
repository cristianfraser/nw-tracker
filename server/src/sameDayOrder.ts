/**
 * The order of the movements of one day: what their documents state, never which was written first (an id says
 * only that, and differs with the order the documents were read in). In a day: the bank's own lines, as its
 * cartola lists them; then the rows of a stated time, by it; then the rest, money in before money out and the
 * larger first, by their accounts and what describes them. The id decides only between rows that state
 * nothing different.
 *
 * A transfer has a line on each of its two accounts, so its place in an account's own ledger is asked for that
 * account ({@link sameDayRank}'s `accountId`).
 */
import { db } from "./db.js";
import { dbStateMemo } from "./dbStateMemo.js";

type Side = {
  id: number;
  account_id: number | null;
  period: string | null;
  position: number | null;
  occurred_at: string | null;
  signed_minor: number;
  currency: string;
  from_key: string;
  to_key: string;
  flow_kind: string;
  units: number;
  description: string;
  document_key: string;
};

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** A row that states the thing before one that does not. */
const statedFirst = <T>(a: T | null, b: T | null, compare: (a: T, b: T) => number): number =>
  a == null || b == null ? Number(a == null) - Number(b == null) : compare(a, b);

function compareSides(a: Side, b: Side): number {
  return (
    statedFirst(a.position, b.position, () => 0) ||
    statedFirst(a.period, b.period, byText) ||
    statedFirst(a.position, b.position, (x, y) => x - y) ||
    statedFirst(a.occurred_at, b.occurred_at, byText) ||
    b.signed_minor - a.signed_minor ||
    byText(a.currency, b.currency) ||
    byText(a.from_key, b.from_key) ||
    byText(a.to_key, b.to_key) ||
    byText(a.flow_kind, b.flow_kind) ||
    b.units - a.units ||
    byText(a.description, b.description) ||
    byText(a.document_key, b.document_key) ||
    a.id - b.id
  );
}

/**
 * Every movement as each of its accounts lists it, and once for a list of several accounts (`account_id` null),
 * where a transfer stands at the line its evidence is.
 */
function readSides(): Side[] {
  return db
    .prepare(
      `WITH m AS (
         SELECT m.id, m.account_id AS own, m.from_account_id AS f, m.to_account_id AS t, m.amount_minor, m.currency,
                COALESCE(fa.import_key, fa.name, '') AS from_key, COALESCE(ta.import_key, ta.name, oa.import_key, oa.name, '') AS to_key,
                COALESCE(m.flow_kind, '') AS flow_kind, COALESCE(m.units_delta, 0) AS units, t.occurred_at,
                e.stated_period AS period, e.stated_position AS position, COALESCE(e.stated_description, '') AS description, COALESCE(e.document_key, '') AS document_key,
                COALESCE(m.account_id, IIF(e.stated_amount_minor < 0, m.from_account_id, m.to_account_id)) AS line_account,
                g.out_listed_period, g.out_listed_position, g.in_listed_period, g.in_listed_position
         FROM movements m
         LEFT JOIN flow_evidence e ON e.source_table = 'movements' AND e.source_row_id = m.id
         LEFT JOIN movement_event_times t ON t.movement_id = m.id
         LEFT JOIN movement_mirror_merges g ON g.transfer_movement_id = m.id
         LEFT JOIN accounts oa ON oa.id = m.account_id LEFT JOIN accounts fa ON fa.id = m.from_account_id LEFT JOIN accounts ta ON ta.id = m.to_account_id)
       SELECT id, NULL AS account_id, period, position, occurred_at, amount_minor AS signed_minor, currency, from_key, to_key, flow_kind, units, description, document_key FROM m
       UNION ALL
       SELECT id, f, IIF(line_account = f, COALESCE(period, out_listed_period), out_listed_period), IIF(line_account = f, COALESCE(position, out_listed_position), out_listed_position),
              occurred_at, -amount_minor, currency, from_key, to_key, flow_kind, units, description, document_key FROM m WHERE f IS NOT NULL
       UNION ALL
       SELECT id, t, IIF(line_account = t, COALESCE(period, in_listed_period), in_listed_period), IIF(line_account = t, COALESCE(position, in_listed_position), in_listed_position),
              occurred_at, amount_minor, currency, from_key, to_key, flow_kind, units, description, document_key FROM m WHERE t IS NOT NULL`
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
