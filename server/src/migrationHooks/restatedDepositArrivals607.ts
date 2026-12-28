import type { Database as DatabaseType } from "better-sqlite3";

type Stamp = { on: string; at: string | null; seq: number | null };
/** Null: its flow was on file before the stamps, so it is older than any. */
type Arrival = Stamp | null;
type Row = { written_as: number; flow_id: number; deposit: string; part: string; renewed_on: string; arrival: Arrival };

const older = (a: Arrival, b: Arrival): Arrival => {
  if (a === null || b === null) return null;
  if (a.on !== b.on) return a.on < b.on ? a : b;
  if ((a.at ?? "") !== (b.at ?? "")) return (a.at ?? "") < (b.at ?? "") ? a : b;
  return (a.seq ?? 0) <= (b.seq ?? 0) ? a : b;
};

/**
 * Migration 607. A renewal booked after the end that covers it was no new money, and arrived as new: its rows take the
 * arrival of the next interest and payout of their deposit that were on file before them. Which came first is told by
 * the ids the rows were written with: a settle writes a deposit's rows in the order of their days, so a later end with
 * a lower id was there already. A row paired since is a transfer with another id, and its merge keeps the one it had.
 */
export function runRestatedDepositArrivals607(dbi: DatabaseType): void {
  const rows = (
    dbi
      .prepare(
        `SELECT COALESCE(CASE WHEN d.part = 'principal' THEN g.in_movement_id ELSE g.out_movement_id END, d.movement_id) AS written_as,
                m.flow_id, d.bank || '|' || d.deposit_number AS deposit, d.part, d.renewed_on,
                s.first_seen_on AS "on", s.first_seen_at AS at, s.first_seen_seq AS seq
           FROM term_deposit_movements d
           JOIN movements m ON m.id = d.movement_id
           LEFT JOIN movement_mirror_merges g ON g.transfer_movement_id = d.movement_id
           LEFT JOIN flow_first_seen s ON s.flow_id = m.flow_id`
      )
      .all() as (Omit<Row, "arrival"> & { on: string | null; at: string | null; seq: number | null })[]
  ).map(({ on, at, seq, ...r }): Row => ({ ...r, arrival: on === null ? null : { on, at, seq } }));

  const put = dbi.prepare(`UPDATE flow_first_seen SET first_seen_on = ?, first_seen_at = ?, first_seen_seq = ? WHERE flow_id = ?`);
  const drop = dbi.prepare(`DELETE FROM flow_first_seen WHERE flow_id = ?`);
  // The deposit's own end, which has no renewal day, is after them all.
  const isAfter = (a: Row, b: Row) => a.renewed_on === "" || a.renewed_on > b.renewed_on;
  for (const row of rows) {
    if (row.renewed_on === "" || row.arrival === null) continue;
    const covering = rows.filter((r) => r.deposit === row.deposit && r.part !== "principal" && r.written_as < row.written_as && isAfter(r, row));
    if (covering.length === 0) continue;
    const next = covering.reduce((a, b) => (isAfter(a, b) ? b : a)).renewed_on;
    const arrival = covering.filter((r) => r.renewed_on === next).reduce<Arrival>((a, r) => older(a, r.arrival), row.arrival);
    if (arrival === row.arrival) continue;
    if (arrival === null) drop.run(row.flow_id);
    else put.run(arrival.on, arrival.at, arrival.seq, row.flow_id);
  }
}
