import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { runCupoCheckDetailStreams400 } from "./cupoCheckDetailStreams400.js";

function checksDb(details: Record<number, unknown>): Database.Database {
  const dbi = new Database(":memory:");
  dbi.exec(`CREATE TABLE cc_bank_cupo_checks (id INTEGER PRIMARY KEY, snapshot_id INTEGER NOT NULL UNIQUE, detail TEXT NOT NULL)`);
  const ins = dbi.prepare(`INSERT INTO cc_bank_cupo_checks (id, snapshot_id, detail) VALUES (?, ?, ?)`);
  for (const [id, detail] of Object.entries(details)) ins.run(Number(id), Number(id) + 100, JSON.stringify(detail));
  return dbi;
}

const detailOf = (dbi: Database.Database, id: number) =>
  JSON.parse((dbi.prepare(`SELECT detail FROM cc_bank_cupo_checks WHERE id = ?`).get(id) as { detail: string }).detail);

const head = { account_id: 7, last_closed_billing_month: "2030-01", close_iso: "2030-01-24" };

describe("migration 400 — stored cupo-check verdicts keep their owed per stream", () => {
  it("rewrites a frame block and foreign entries into streams (frame first, the others by code), once", () => {
    const frame = { currency: "clp", facturado: 1000, installment_remainder: 200, remaining_cuotas: 2, open_cycle_lines: 30, total: 1230 };
    const dbi = checksDb({
      1: { reason: null, owed: { ...head, frame, foreign: { usd: { facturado: 12.5, open_cycle_lines: 3.25, total: 15.75 }, eur: { facturado: 1, open_cycle_lines: 0, total: 1, installment_remainder: 4, remaining_cuotas: 1 } } } },
      2: { reason: "not comparable", owed: null },
    });

    expect(runCupoCheckDetailStreams400(dbi)).toBe(1);
    expect(runCupoCheckDetailStreams400(dbi)).toBe(0);

    expect(detailOf(dbi, 1)).toEqual({
      reason: null,
      owed: {
        ...head,
        frame_currency: "clp",
        streams: [
          { currency: "clp", facturado: 1000, installment_remainder: 200, remaining_cuotas: 2, open_cycle_lines: 30, total: 1230 },
          { currency: "eur", facturado: 1, installment_remainder: 4, remaining_cuotas: 1, open_cycle_lines: 0, total: 1 },
          { currency: "usd", facturado: 12.5, installment_remainder: 0, remaining_cuotas: 0, open_cycle_lines: 3.25, total: 15.75 },
        ],
      },
    });
    expect(detailOf(dbi, 2)).toEqual({ reason: "not comparable", owed: null });
  });

  it("throws on an owed in no known shape, and on a block with keys it does not know", () => {
    expect(() => runCupoCheckDetailStreams400(checksDb({ 1: { reason: null, owed: { ...head, clp: { facturado: 1, open_cycle_lines: 0, total: 1 } } } }))).toThrow(
      /snapshot 101: owed is in no known shape/
    );
    const frame = { currency: "usd", facturado: 1, installment_remainder: 0, remaining_cuotas: 0, open_cycle_lines: 0, total: 1 };
    expect(() =>
      runCupoCheckDetailStreams400(checksDb({ 1: { reason: null, owed: { ...head, frame, foreign: { eur: { facturado: 1, open_cycle_lines: 0, total: 1, cupo: 9 } } } } }))
    ).toThrow(/owed\.foreign\.eur has unknown keys cupo/);
  });
});
