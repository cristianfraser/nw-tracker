import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { claimLedgerRows, type LedgerCandidate } from "./ledgerClaims.js";

const candidateLists = fc.array(
  fc.option(fc.array(fc.record({ id: fc.integer({ min: 1, max: 8 }), distance: fc.integer({ min: 0, max: 5 }) }), { maxLength: 5 }), {
    nil: null,
  }),
  { maxLength: 10 }
);

/** One id once per list, as the importers' queries return them. */
function distinctIds(lists: (LedgerCandidate[] | null)[]): (LedgerCandidate[] | null)[] {
  return lists.map((l) => (l == null ? null : [...new Map(l.map((c) => [c.id, c])).values()]));
}

describe("claimLedgerRows", () => {
  it("claims each row once, only a row the record accepts and nobody took, and leaves no claimable row behind", () => {
    fc.assert(
      fc.property(candidateLists, fc.uniqueArray(fc.integer({ min: 1, max: 8 }), { maxLength: 3 }), (raw, takenIds) => {
        const lists = distinctIds(raw);
        const taken = new Set(takenIds);
        const claimed = claimLedgerRows(lists, taken);
        expect(claimed).toHaveLength(lists.length);
        const used = claimed.filter((id): id is number => id != null);
        expect(new Set(used).size).toBe(used.length);
        claimed.forEach((id, i) => {
          if (id == null) {
            // Unclaimed: every row it would accept is taken or claimed by another record.
            for (const c of lists[i] ?? []) expect(taken.has(c.id) || used.includes(c.id)).toBe(true);
            return;
          }
          expect(taken.has(id)).toBe(false);
          expect((lists[i] ?? []).some((c) => c.id === id)).toBe(true);
        });
      })
    );
  });

  // The importers' contract: the staged mails are sent whole every run, and a mail stands for one
  // ledger row. Whatever part of them an earlier run wrote, a run leaves exactly one row per mail —
  // two mails of the same money a few days apart (2026-12-15, «Compraste dólares») are two rows.
  it("leaves one ledger row per mail whatever an earlier run wrote, and a rerun writes nothing", () => {
    const WINDOW = 5;
    const mail = fc.record({ day: fc.integer({ min: 0, max: 15 }), amount: fc.integer({ min: 1, max: 3 }), onFile: fc.boolean() });
    fc.assert(
      fc.property(fc.array(mail, { maxLength: 12 }), (mails) => {
        let nextId = 1;
        const ledger = mails.filter((m) => m.onFile).map((m) => ({ id: nextId++, day: m.day, amount: m.amount }));
        const run = () => {
          const candidates = mails.map((m) =>
            ledger
              .filter((r) => r.amount === m.amount && Math.abs(r.day - m.day) <= WINDOW)
              .map((r) => ({ id: r.id, distance: Math.abs(r.day - m.day) }))
          );
          const claimed = claimLedgerRows(candidates);
          let written = 0;
          claimed.forEach((id, i) => {
            if (id != null) return;
            ledger.push({ id: nextId++, day: mails[i]!.day, amount: mails[i]!.amount });
            written += 1;
          });
          return written;
        };
        run();
        expect(ledger).toHaveLength(mails.length);
        expect(run()).toBe(0);
      })
    );
  });
});
