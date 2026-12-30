import { afterEach, describe, expect, it } from "vitest";
import { withAgreeingBalances } from "./test/cartolaFixtureBalances.js";
import type { BankAccountMovementsPayload } from "nw-tracker-contracts";
import { readOnChileDay } from "./test/listingFetch.js";
import { db } from "./db.js";
import { applyBankAccountMovements } from "./bankAccountMovementsApply.js";
import { importCheckingCartola } from "./checkingCartolaImport.js";
import type { ParsedCheckingCartola } from "./checkingCartolaParse.js";
import { checkingMovementBalanceAtMonthEnd, nonAnchorClpFlowTotals } from "./checkingCartolaBalances.js";
import {
  importCheckingPartialMovements,
  partialMovementNote,
  type PartialBankMovement,
} from "./checkingPartialMovementsImport.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";
import { IngestRefusal, rolledBack } from "./ingestReceiver.js";
import { bankPostedOn, occurredOnBasis, redateMovementKeepingBankDay } from "./movementBankPostings.js";
import { convertMirrorPairs, undoMirrorConversion } from "./movementMirrorConvert.js";
import { insertMovement } from "./movementWrites.js";

// Santander's bank day ends at 14:00: a movement after the cutoff is listed under the next
// workday. The listing is stored on the day it was read, the bank's day kept as posting day.

const PREFIX = "vitest-fwd";

function checkingId(): number {
  const row = db
    .prepare(
      `SELECT a.id FROM accounts a JOIN asset_groups g ON g.id = a.asset_group_id
       WHERE g.slug LIKE '%cuenta_corriente%' ORDER BY a.id LIMIT 1`
    )
    .get() as { id: number } | undefined;
  if (!row) throw new Error("test DB has no cuenta corriente");
  return row.id;
}

const row = (occurred_on: string, amount_clp: number, what: string): PartialBankMovement => ({
  occurred_on,
  amount_clp,
  description: `${PREFIX} ${what}`,
  document_no: "",
});

function stored(accountId: number, mv: PartialBankMovement): { id: number; occurred_on: string } | undefined {
  return db
    .prepare(`SELECT id, occurred_on FROM movements WHERE account_id = ? AND note = ?`)
    .get(accountId, partialMovementNote(mv)) as { id: number; occurred_on: string } | undefined;
}

function cleanup(): void {
  const id = checkingId();
  db.prepare(`DELETE FROM movements WHERE account_id = ? AND note LIKE ?`).run(id, `%${PREFIX}%`);
  db.prepare(`DELETE FROM checking_cartola_imports WHERE account_id = ? AND source_file LIKE ?`).run(id, `${PREFIX}%`);
  db.prepare(`DELETE FROM import_batches WHERE filename LIKE ?`).run(`${PREFIX}%`);
}

afterEach(cleanup);

describe("a recent-movements row the bank dated after the day the listing was read", () => {
  it("is stored on the fetch day with its bank date as posting day; rows on or before it keep their date", () => {
    cleanup();
    const account = checkingId();
    const late = row("1801-03-16", -15_000, "Giro Nacional VD");
    const sameDay = row("1801-03-15", -1_000, "same day");
    const res = importCheckingPartialMovements(account, [late, sameDay], readOnChileDay("1801-03-15"));
    expect(res.inserted).toBe(2);

    const lateRow = stored(account, late)!;
    expect(lateRow.occurred_on).toBe("1801-03-15");
    expect(bankPostedOn(lateRow.id, account)).toBe("1801-03-16");
    expect(occurredOnBasis(lateRow.id, account)).toBe("fetch");
    const sameRow = stored(account, sameDay)!;
    expect(sameRow.occurred_on).toBe("1801-03-15");
    expect(db.prepare(`SELECT 1 FROM movement_bank_postings WHERE movement_id = ?`).get(sameRow.id)).toBeUndefined();

    // Reconciliation against the bank reads the bank's day.
    expect(nonAnchorClpFlowTotals(account, { fromYmd: "1801-03-16", toYmd: "1801-03-16" }).net_clp).toBe(-15_000);
    expect(nonAnchorClpFlowTotals(account, { fromYmd: "1801-03-15", toYmd: "1801-03-15" }).net_clp).toBe(-1_000);
  });

  it("dedupes the same listing sent again and a later listing that still shows the row", () => {
    cleanup();
    const account = checkingId();
    const late = row("1801-03-16", -15_000, "Giro Nacional VD");
    importCheckingPartialMovements(account, [late], readOnChileDay("1801-03-15"));
    expect(importCheckingPartialMovements(account, [late], readOnChileDay("1801-03-15"))).toMatchObject({
      inserted: 0,
      skipped_duplicate: 1,
    });
    const next = row("1801-03-17", -2_000, "next day");
    expect(importCheckingPartialMovements(account, [late, next], readOnChileDay("1801-03-17"))).toMatchObject({
      inserted: 1,
      skipped_duplicate: 1,
    });
    expect(stored(account, late)!.occurred_on).toBe("1801-03-15");
    expect(
      (db.prepare(`SELECT COUNT(*) AS n FROM movements WHERE account_id = ? AND note LIKE ?`).get(account, `%${PREFIX}%`) as { n: number }).n
    ).toBe(2);
  });

  it("keeps the real day when the monthly cartola replaces the daily row", () => {
    cleanup();
    const account = checkingId();
    const late = row("1801-03-16", -15_000, "Giro Nacional VD");
    importCheckingPartialMovements(account, [late], readOnChileDay("1801-03-15"));
    const cartola: ParsedCheckingCartola = {
      source_file: `${PREFIX}-cartola.xlsx`,
      period_month: "1801-03",
      period_from: "1801-03-01",
      period_to: "1801-03-31",
      saldo_inicial_clp: 50_000,
      saldo_final_clp: 35_000,
      movements: [{ occurred_on: "1801-03-16", amount_clp: -15_000, branch: "Principal", description: late.description, document_no: "" }],
      skipped: [],
      notes: [],
    };
    try {
      const dailyId = stored(account, late)!.id;
      const imported = importCheckingCartola(account, withAgreeingBalances(account, cartola));
      expect(imported.partialsRestated).toBe(1);
      expect(stored(account, late)).toBeUndefined();
      const official = db
        .prepare(`SELECT id, occurred_on FROM movements WHERE account_id = ? AND note LIKE ?`)
        .get(account, `import:cartola|1801-03|%${PREFIX}%`) as { id: number; occurred_on: string };
      expect(official.id).toBe(dailyId);
      expect(official.occurred_on).toBe("1801-03-15");
      expect(bankPostedOn(official.id, account)).toBe("1801-03-16");
      expect(occurredOnBasis(official.id, account)).toBe("fetch");
      // A later listing that still shows the row is covered by the cartola, on the bank's day.
      expect(importCheckingPartialMovements(account, [late], readOnChileDay("1801-03-17"))).toMatchObject({
        inserted: 0,
        skipped_superseded_by_cartola: 1,
      });
    } finally {
      db.prepare(`DELETE FROM movements WHERE account_id = ? AND note LIKE ?`).run(account, `import:cartola|1801-03|%`);
      db.prepare(`DELETE FROM checking_cartola_imports WHERE account_id = ? AND period_month = '1801-03'`).run(account);
    }
  });

  it("across a month boundary, the month table still files it in the bank's month", () => {
    cleanup();
    const account = checkingId();
    const late = row("1801-05-01", -7_000, "after cutoff on the 30th");
    const aprilBefore = checkingMovementBalanceAtMonthEnd(account, "1801-04");
    const mayBefore = checkingMovementBalanceAtMonthEnd(account, "1801-05");
    importCheckingPartialMovements(account, [late], readOnChileDay("1801-04-30"));
    expect(stored(account, late)!.occurred_on).toBe("1801-04-30");
    expect(nonAnchorClpFlowTotals(account, { fromYmd: "1801-04-01", toYmd: "1801-04-30" }).net_clp).toBe(0);
    expect(nonAnchorClpFlowTotals(account, { fromYmd: "1801-05-01", toYmd: "1801-05-31" }).net_clp).toBe(-7_000);
    expect(checkingMovementBalanceAtMonthEnd(account, "1801-04")).toBe(aprilBefore);
    expect(checkingMovementBalanceAtMonthEnd(account, "1801-05")).toBe(mayBefore - 7_000);
  });

  it("a peso listing without the instant it was read is refused", () => {
    const payload: BankAccountMovementsPayload = {
      account: { issuer: "santander", product: "checking", currency: "clp" },
      movements: [{ date: "1801-03-16", description: `${PREFIX} x`, currency: "clp", amount: -1, document_no: null, wire_reference: null }],
      rejected_rows: [],
    };
    let err: unknown = null;
    try {
      applyBankAccountMovements(payload, `${PREFIX}.xlsx`, undefined);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(IngestRefusal);
    expect((err as IngestRefusal).code).toBe("missing_fetched_at");
    expect(stored(checkingId(), row("1801-03-16", -1, "x"))).toBeUndefined();
  });
});

describe("a listing's new rows are stamped in the listing's time order", () => {
  const seqOf = (accountId: number, mv: PartialBankMovement) =>
    (
      db
        .prepare(
          `SELECT f.first_seen_seq AS seq FROM movements m JOIN flow_first_seen f ON f.flow_id = m.flow_id
           WHERE m.account_id = ? AND m.note = ?`
        )
        .get(accountId, partialMovementNote(mv)) as { seq: number }
    ).seq;

  it("newest first by default: the bottom row is the oldest write", () => {
    cleanup();
    const account = checkingId();
    const newer = row("1801-04-10", -1_000, "order newer");
    const older = row("1801-04-10", -2_000, "order older");
    importCheckingPartialMovements(account, [newer, older], readOnChileDay("1801-04-10"));
    expect(seqOf(account, older)).toBeLessThan(seqOf(account, newer));
  });

  it("a feeder that lists oldest first says so", () => {
    cleanup();
    const account = checkingId();
    const older = row("1801-04-11", -1_000, "order older");
    const newer = row("1801-04-11", -2_000, "order newer");
    importCheckingPartialMovements(account, [older, newer], readOnChileDay("1801-04-11"), "oldest_first");
    expect(seqOf(account, older)).toBeLessThan(seqOf(account, newer));
  });
});

describe("a row's day, whichever document of the bank is read first", () => {
  const late = row("1801-05-01", -7_000, "after cutoff on the 30th");
  const account = checkingId();
  const documents = {
    "listing of the 29th": () => importCheckingPartialMovements(account, [late], readOnChileDay("1801-04-29")),
    "listing of the 30th": () => importCheckingPartialMovements(account, [late], readOnChileDay("1801-04-30")),
    "listing of the 2nd": () => importCheckingPartialMovements(account, [late], readOnChileDay("1801-05-02")),
    cartola: () =>
      importCheckingCartola(
        account,
        withAgreeingBalances(account, {
          source_file: `${PREFIX}-order.xlsx`,
          period_month: "1801-05",
          period_from: "1801-05-01",
          period_to: "1801-05-31",
          saldo_inicial_clp: 50_000,
          saldo_final_clp: 43_000,
          movements: [{ occurred_on: late.occurred_on, amount_clp: late.amount_clp, branch: "Principal", description: late.description, document_no: "" }],
          skipped: [],
          notes: [],
        })
      ),
  };
  type Name = keyof typeof documents;
  const orders = (names: readonly Name[]): Name[][] => (names.length === 0 ? [[]] : names.flatMap((n) => orders(names.filter((o) => o !== n)).map((rest) => [n, ...rest])));
  const rows = () =>
    db
      .prepare(
        `SELECT m.occurred_on, m.from_account_id IS NOT NULL AS paired, b.posted_on, b.occurred_on_basis AS basis, f.occurred_on AS flow_day
         FROM movements m JOIN flows f ON f.id = m.flow_id LEFT JOIN movement_bank_postings b ON b.movement_id = m.id AND b.account_id = ?
         WHERE m.amount_minor IN (-7000, 7000) AND m.occurred_on LIKE '1801-%' AND COALESCE(m.account_id, m.from_account_id) = ?`
      )
      .all(account, account);

  it.each(orders(["listing of the 29th", "listing of the 30th", "listing of the 2nd", "cartola"]))("is the earliest read's: %s, %s, %s, %s", (...order) => {
    const left = rolledBack(() => {
      for (const name of order) documents[name]();
      return rows();
    });
    expect(left).toEqual([{ occurred_on: "1801-04-29", paired: 0, posted_on: "1801-05-01", basis: "fetch", flow_day: "1801-04-29" }]);
  });

  it("a day another document states stays", () => {
    const left = rolledBack(() => {
      documents.cartola();
      const { id } = db.prepare(`SELECT id FROM movements WHERE account_id = ? AND amount_minor = -7000 AND occurred_on = '1801-05-01'`).get(account) as { id: number };
      redateMovementKeepingBankDay({ movementId: id, accountId: account, occurredOn: "1801-04-30", bankPostedOn: "1801-05-01" });
      documents["listing of the 29th"]();
      return rows();
    });
    expect(left).toEqual([{ occurred_on: "1801-04-30", paired: 0, posted_on: "1801-05-01", basis: "evidence", flow_day: "1801-04-30" }]);
  });

  it("holds for the half of a transfer the app paired by itself, and for the row its undo gives back", () => {
    const other = db.prepare(`SELECT a.id FROM accounts a JOIN asset_groups g ON g.id = a.asset_group_id WHERE g.slug LIKE '%cuenta_vista%' ORDER BY a.id LIMIT 1`).pluck().get() as number;
    const left = rolledBack(() => {
      documents.cartola();
      const out = db.prepare(`SELECT id FROM movements WHERE account_id = ? AND amount_minor = -7000 AND occurred_on = '1801-05-01'`).pluck().get(account) as number;
      const inn = insertMovement({ accountId: other, amount: 7_000, currency: "clp", occurredOn: "1801-05-01", unitsDelta: null, note: `${PREFIX} arrival`, evidence: APP_EVIDENCE });
      const [made] = convertMirrorPairs([{ out_movement_id: out, in_movement_id: inn }], { automatic: "named_counterpart" }).converted;
      documents["listing of the 29th"]();
      const paired = rows();
      const { restored_out_id } = undoMirrorConversion(made!.transfer_movement_id);
      return { paired, undone: db.prepare(`SELECT occurred_on FROM movements WHERE id = ?`).pluck().get(restored_out_id) };
    });
    expect(left.paired).toEqual([{ occurred_on: "1801-04-29", paired: 1, posted_on: "1801-05-01", basis: "fetch", flow_day: "1801-04-29" }]);
    expect(left.undone).toBe("1801-04-29");
  });
});
