import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { READ_AFTER_ROWS } from "./test/listingFetch.js";
import { db } from "./db.js";
import {
  bankDateInPostingWindowOf,
  findMatchingTransferLegId,
  lastPostingDayOf,
  supersedeImportedCheckingRowsForTransfer,
} from "./checkingTransferLegReconcile.js";
import { addDaysIso } from "nw-tracker-contracts";
import { chileHolidaysCoveredFromYear } from "./marketHolidays.js";
import { importCheckingPartialMovements } from "./checkingPartialMovementsImport.js";
import { bankPostedOn } from "./movementBankPostings.js";
import type { PartialBankMovement } from "./checkingPartialMovementsImport.js";
import { stateListingFactsOfFixtures } from "./test/dailyListingFacts.js";

const NOTE = "vitest-transfer-dedup";
const A_NAME = "vitest-dedup-checking";
const B_NAME = "vitest-dedup-brokerage";
const DATE = "2026-07-01";

function mv(amount_clp: number, description: string): PartialBankMovement {
  return { occurred_on: DATE, amount_clp, description, document_no: "" };
}

describe("checking import dedup against manual internal transfer legs", () => {
  let checkingId = 0;
  let brokerageId = 0;

  beforeAll(() => {
    const leaf = db.prepare(`SELECT id FROM asset_groups LIMIT 1`).get() as { id: number } | undefined;
    if (!leaf) return;
    db.prepare(`DELETE FROM movements WHERE note = ?`).run(NOTE);
    db.prepare(`DELETE FROM movements WHERE note LIKE 'import:cartola-partial|%' AND occurred_on = ?`).run(DATE);
    db.prepare(`DELETE FROM accounts WHERE name IN (?, ?)`).run(A_NAME, B_NAME);
    const ins = db.prepare(`INSERT INTO accounts (asset_group_id, name) VALUES (?, ?)`);
    checkingId = Number(ins.run(leaf.id, A_NAME).lastInsertRowid);
    brokerageId = Number(ins.run(leaf.id, B_NAME).lastInsertRowid);

    // Two manual internal transfer legs touching the checking account:
    //   brokerage → checking  +6,000,000 (abono)
    //   checking  → brokerage −5,000,000 (cargo)
    const insT = db.prepare(
      `INSERT INTO movements (account_id, from_account_id, to_account_id, amount_minor, currency, occurred_on, note)
       VALUES (NULL, ?, ?, ?, 'clp', ?, ?)`
    );
    insT.run(brokerageId, checkingId, 6_000_000, DATE, NOTE);
    insT.run(checkingId, brokerageId, 5_000_000, DATE, NOTE);
  });

  afterAll(() => {
    db.prepare(`DELETE FROM movements WHERE note = ?`).run(NOTE);
    db.prepare(`DELETE FROM movements WHERE note LIKE 'import:cartola-partial|%' AND occurred_on = ?`).run(DATE);
    db.prepare(`DELETE FROM accounts WHERE name IN (?, ?)`).run(A_NAME, B_NAME);
  });

  it("matches an abono/cargo by signed amount to the right transfer leg", () => {
    if (!checkingId) return;
    const consumed = new Set<number>();
    const abono = findMatchingTransferLegId(checkingId, "clp", DATE, 6_000_000, consumed);
    expect(abono).not.toBeNull();
    consumed.add(abono!);
    const cargo = findMatchingTransferLegId(checkingId, "clp", DATE, -5_000_000, consumed);
    expect(cargo).not.toBeNull();
    expect(cargo).not.toBe(abono);
    // No third leg of +6M → one-to-one, the already-consumed one isn't matched again.
    expect(findMatchingTransferLegId(checkingId, "clp", DATE, 6_000_000, consumed)).toBeNull();
  });

  it("matches within the business-day window (transfer Fri, bank posts Mon)", () => {
    if (!checkingId || !brokerageId) return;
    const FRIDAY = "2026-07-03";
    const MONDAY = "2026-07-06"; // priorChileBusinessDay(Mon) = Fri (Sat/Sun between)
    db.prepare(
      `INSERT INTO movements (account_id, from_account_id, to_account_id, amount_minor, currency, occurred_on, note)
       VALUES (NULL, ?, ?, 3333333, 'clp', ?, ?)`
    ).run(brokerageId, checkingId, FRIDAY, NOTE); // brokerage → checking, +3,333,333 abono

    // Bank posts it on Monday; the Friday leg must still be found within the window.
    const consumed = new Set<number>();
    expect(findMatchingTransferLegId(checkingId, "clp", MONDAY, 3_333_333, consumed)).not.toBeNull();

    // A same-amount bank row two business days later is outside the window → no match.
    expect(
      findMatchingTransferLegId(checkingId, "clp", "2026-07-07", 3_333_333, new Set())
    ).toBeNull();
  });

  it("a leg one cartola lists is not the next cartola's equal line of the next bank day", () => {
    const [FRIDAY, MONDAY] = ["2026-07-03", "2026-07-06"];
    const find = (day: string) => findMatchingTransferLegId(checkingId, "clp", day, -4_444_444, new Set());
    const transfer = Number(
      db
        .prepare(
          `INSERT INTO movements (account_id, from_account_id, to_account_id, amount_minor, currency, occurred_on, note)
           VALUES (NULL, ?, ?, 4444444, 'clp', ?, ?)`
        )
        .run(checkingId, brokerageId, FRIDAY, NOTE).lastInsertRowid
    );
    // The row the merge folded: a listing of the last days names no cartola, and may be on another day than it.
    db.prepare(
      `INSERT INTO movement_mirror_merges (transfer_movement_id, out_movement_id, out_occurred_on, out_amount_minor, out_currency, in_movement_id, in_occurred_on, in_amount_minor, in_currency, out_listed_on)
       VALUES (?, 999999901, ?, -4444444, 'clp', 999999902, ?, 4444444, 'clp', ?)`
    ).run(transfer, FRIDAY, FRIDAY, FRIDAY);
    expect(find(MONDAY)).toBe(transfer);
    db.prepare(`UPDATE movement_mirror_merges SET out_listed_period = '2026-07' WHERE transfer_movement_id = ?`).run(transfer);
    expect(find(MONDAY)).toBeNull();
    expect(find(FRIDAY)).toBe(transfer);
    // A row that became the transfer itself says it on its own evidence.
    db.prepare(`DELETE FROM movement_mirror_merges WHERE transfer_movement_id = ?`).run(transfer);
    expect(find(MONDAY)).toBe(transfer);
    db.prepare(`UPDATE flow_evidence SET source_kind = 'cartola', stated_on = ?, stated_amount_minor = -4444444 WHERE source_table = 'movements' AND source_row_id = ?`).run(FRIDAY, transfer);
    expect(find(MONDAY)).toBeNull();
    expect(find(FRIDAY)).toBe(transfer);
    // It says nothing of the other account's side.
    expect(findMatchingTransferLegId(brokerageId, "clp", MONDAY, 4_444_444, new Set())).toBe(transfer);
  });

  it("web-paste import skips the two matching bank rows and inserts the rest", () => {
    if (!checkingId) return;
    const res = importCheckingPartialMovements(checkingId, [
      mv(6_000_000, "TRASPASO DESDE INVERSIONES"),
      mv(-5_000_000, "TRASPASO A INVERSIONES"),
      mv(-42_000, "PANADERIA"),
    ], READ_AFTER_ROWS);
    expect(res.skipped_superseded_by_transfer).toBe(2);
    expect(res.inserted).toBe(1);
    // Only the unrelated bank row got inserted; the two transfers still stand as the single record.
    const partials = db
      .prepare(
        `SELECT COUNT(*) AS c FROM movements WHERE account_id = ? AND note LIKE 'import:cartola-partial|%'`
      )
      .get(checkingId) as { c: number };
    expect(partials.c).toBe(1);
  });
});

describe("reverse dedup: transfer created after the bank row was imported", () => {
  const CC_NAME = "vitest-rev-cc";
  const BRK_NAME = "vitest-rev-brk";
  let checkingId = 0;
  let brokerageId = 0;

  function cleanup() {
    db.prepare(
      `DELETE FROM movements
       WHERE account_id IN (SELECT id FROM accounts WHERE name IN (?, ?))
          OR from_account_id IN (SELECT id FROM accounts WHERE name IN (?, ?))
          OR to_account_id IN (SELECT id FROM accounts WHERE name IN (?, ?))`
    ).run(CC_NAME, BRK_NAME, CC_NAME, BRK_NAME, CC_NAME, BRK_NAME);
    db.prepare(`DELETE FROM accounts WHERE name IN (?, ?)`).run(CC_NAME, BRK_NAME);
  }

  function insertTransfer(amount: number, occurredOn: string): number {
    return Number(
      db
        .prepare(
          `INSERT INTO movements (account_id, from_account_id, to_account_id, amount_minor, currency, occurred_on, note)
           VALUES (NULL, ?, ?, ?, 'clp', ?, 'vitest transfer')`
        )
        .run(brokerageId, checkingId, amount, occurredOn).lastInsertRowid
    );
  }

  beforeAll(() => {
    const cc = db.prepare(`SELECT id FROM asset_groups WHERE slug LIKE '%__cuenta_corriente' LIMIT 1`).get() as
      | { id: number }
      | undefined;
    const any = db.prepare(`SELECT id FROM asset_groups LIMIT 1`).get() as { id: number } | undefined;
    if (!cc || !any) return;
    cleanup();
    checkingId = Number(db.prepare(`INSERT INTO accounts (asset_group_id, name) VALUES (?, ?)`).run(cc.id, CC_NAME).lastInsertRowid);
    brokerageId = Number(db.prepare(`INSERT INTO accounts (asset_group_id, name) VALUES (?, ?)`).run(any.id, BRK_NAME).lastInsertRowid);
  });

  afterAll(cleanup);

  it("removes an already-imported bank row that a new transfer supersedes (Fri transfer, Mon bank row)", () => {
    if (!checkingId || !brokerageId) return;
    // Bank already imported a +6,000,000 abono dated Monday.
    const bankId = Number(
      db
        .prepare(
          `INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note) VALUES (?, 6000000, 'clp', '2026-07-06', ?)`
        )
        .run(checkingId, "import:cartola-partial|2026-07-06|6000000|TRASPASO").lastInsertRowid
    );
    stateListingFactsOfFixtures();

    // Something the user hung off the bank row (a refund mark) must survive the row.
    const bankFlow = (db.prepare(`SELECT flow_id FROM movements WHERE id = ?`).get(bankId) as { flow_id: number }).flow_id;
    db.prepare(`INSERT INTO flow_refunds (flow_id, category_id) SELECT ?, id FROM cc_expense_categories ORDER BY id LIMIT 1`).run(bankFlow);

    // User records the transfer effective Friday (brokerage → checking, 6M).
    const transferId = insertTransfer(6_000_000, "2026-07-03");
    const res = supersedeImportedCheckingRowsForTransfer(transferId, brokerageId, checkingId, 6_000_000, "2026-07-03");
    expect(res.removed_ids).toContain(bankId);
    // Adoption: the transfer took over the bank row's flow, and the mark with it.
    expect((db.prepare(`SELECT flow_id FROM movements WHERE id = ?`).get(transferId) as { flow_id: number }).flow_id).toBe(bankFlow);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM flow_refunds WHERE flow_id = ?`).get(bankFlow)).toEqual({ n: 1 });
    db.prepare(`DELETE FROM flow_refunds WHERE flow_id = ?`).run(bankFlow);
    expect(db.prepare(`SELECT 1 AS o FROM movements WHERE id = ?`).get(bankId)).toBeUndefined();
    // The deleted bank row's date stays as the transfer's posting day on checking.
    expect(bankPostedOn(transferId, checkingId)).toBe("2026-07-06");
    expect(bankPostedOn(transferId, brokerageId)).toBe("2026-07-03");
  });

  it("leaves a bank row outside the window untouched", () => {
    if (!checkingId || !brokerageId) return;
    const bankId = Number(
      db
        .prepare(`INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note) VALUES (?, 1234567, 'clp', '2026-07-15', ?)`)
        .run(checkingId, "import:cartola-partial|2026-07-15|1234567|OTRO").lastInsertRowid
    );
    stateListingFactsOfFixtures();
    const transferId = insertTransfer(1_234_567, "2026-07-03");
    const res = supersedeImportedCheckingRowsForTransfer(transferId, brokerageId, checkingId, 1_234_567, "2026-07-03");
    expect(res.removed_ids).not.toContain(bankId);
    expect(db.prepare(`SELECT 1 AS o FROM movements WHERE id = ?`).get(bankId)).toBeDefined();
    db.prepare(`DELETE FROM movements WHERE id = ?`).run(bankId);
  });
});

describe("the posting window of a year with no holiday calendar, at the year's end", () => {
  const weekday = (ymd: string) => new Date(`${ymd}T00:00:00Z`).getUTCDay();
  /** Banks closed: weekends, 31 December, 1 January, and 2 January when the 1st is a Sunday. */
  const closed = (ymd: string) => {
    const md = ymd.slice(5);
    return weekday(ymd) === 0 || weekday(ymd) === 6 || md === "12-31" || md === "01-01" || (md === "01-02" && weekday(ymd) === 1);
  };
  const postingDayOf = (paidOn: string) => {
    let day = addDaysIso(paidOn, 1);
    while (closed(day)) day = addDaysIso(day, 1);
    return day;
  };

  it("holds the real posting day of a payment made on the 29th, 30th or 31st, for every weekday they fall on", () => {
    const years = [2006, 2007, 2008, 2009, 2010, 2011, 2012, 2013, 2014, 2015, 2016];
    expect(years.every((y) => y < chileHolidaysCoveredFromYear())).toBe(true);
    expect(new Set(years.map((y) => weekday(`${y}-12-30`))).size).toBe(7);
    let longest = 0;
    for (const year of years) {
      for (const paidOn of [`${year}-12-29`, `${year}-12-30`, `${year}-12-31`]) {
        const posted = postingDayOf(paidOn);
        expect(bankDateInPostingWindowOf(posted, paidOn), `${paidOn} posted ${posted}`).toBe(true);
        expect(lastPostingDayOf(paidOn) >= posted, `${paidOn} posted ${posted}`).toBe(true);
        longest = Math.max(longest, (Date.parse(posted) - Date.parse(paidOn)) / 86_400_000);
      }
    }
    // Wednesday the 30th to Monday the 4th.
    expect(longest).toBe(5);
  });
});
