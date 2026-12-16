import { minorAmountSql } from "./moneySql.js";
import { afterAll, describe, expect, it } from "vitest";
import { withFixtureFacts } from "./test/dailyListingFacts.js";
import { BILL_LINKS_SQL, billLinkPurchaseKey, insertBillLink } from "./flows/flowLinks.js";
import { cartolaCashAccountIdOptional } from "./movementBalanceCashAccounts.js";
import { fixtureMovement } from "./test/flowFixtures.js";
import { db } from "./db.js";
import {
  assignPurchaseToRealEstateExpense,
  assignPurchasesToRealEstateExpenses,
  deleteRealEstateExpenseEntry,
  loadGastosLinesForRealEstateMatching,
  updateRealEstateExpenseBillMonth,
  updateRealEstateExpenseConsumption,
} from "./realEstateExpenseMatching.js";
import { listRealEstateUnlinkedPurchases } from "./flowsRealEstateExpenses.js";

const FIXTURE_ACCOUNT_SLUG = "vitest_apartment";

function ensureFixtureExpenseAccount(): number {
  db.prepare(
    `INSERT OR IGNORE INTO expense_groups (slug, label, sort_order) VALUES ('real_estate', 'Inmuebles', 0)`
  ).run();
  const group = db.prepare(`SELECT id FROM expense_groups WHERE slug = 'real_estate'`).get() as {
    id: number;
  };
  db.prepare(
    `INSERT OR IGNORE INTO expense_accounts (group_id, slug, label, sort_order) VALUES (?, ?, 'Vitest Apartment', 999)`
  ).run(group.id, FIXTURE_ACCOUNT_SLUG);
  const account = db
    .prepare(`SELECT id FROM expense_accounts WHERE group_id = ? AND slug = ?`)
    .get(group.id, FIXTURE_ACCOUNT_SLUG) as { id: number };
  return account.id;
}

function insertFixtureEntry(accountId: number, note: string | null): number {
  const r = db
    .prepare(
      `INSERT INTO expense_entries (amount_minor, spent_on, category, note, expense_account_id)
       VALUES (12345, '2024-05-31', 'gas', ?, ?)`
    )
    .run(note, accountId);
  return Number(r.lastInsertRowid);
}

afterAll(() => {
  const account = db
    .prepare(
      `SELECT a.id FROM expense_accounts a JOIN expense_groups g ON g.id = a.group_id
       WHERE g.slug = 'real_estate' AND a.slug = ?`
    )
    .get(FIXTURE_ACCOUNT_SLUG) as { id: number } | undefined;
  if (account) {
    db.prepare(`DELETE FROM expense_entries WHERE expense_account_id = ?`).run(account.id);
    db.prepare(`DELETE FROM expense_accounts WHERE id = ?`).run(account.id);
  }
});

describe("updateRealEstateExpenseConsumption", () => {
  it("sets and clears m3 on a gas entry", () => {
    const accountId = ensureFixtureExpenseAccount();
    const entryId = insertFixtureEntry(accountId, null);

    updateRealEstateExpenseConsumption(entryId, { kwh: null, m3: 8.5 });
    let row = db.prepare(`SELECT kwh, m3 FROM expense_entries WHERE id = ?`).get(entryId) as {
      kwh: number | null;
      m3: number | null;
    };
    expect(row.kwh).toBeNull();
    expect(row.m3).toBeCloseTo(8.5, 6);

    updateRealEstateExpenseConsumption(entryId, { kwh: null, m3: null });
    row = db.prepare(`SELECT kwh, m3 FROM expense_entries WHERE id = ?`).get(entryId) as {
      kwh: number | null;
      m3: number | null;
    };
    expect(row.kwh).toBeNull();
    expect(row.m3).toBeNull();

    db.prepare(`DELETE FROM expense_entries WHERE id = ?`).run(entryId);
  });

  it("kwh belongs to electricidad, m3 to gas — cross-kind values throw", () => {
    const accountId = ensureFixtureExpenseAccount();
    const gasEntryId = insertFixtureEntry(accountId, null);
    expect(() => updateRealEstateExpenseConsumption(gasEntryId, { kwh: 250, m3: null })).toThrow(
      /kwh belongs to electricidad/
    );

    const luzEntryId = Number(
      db
        .prepare(
          `INSERT INTO expense_entries (amount_minor, spent_on, category, expense_account_id)
           VALUES (12345, '2024-05-31', 'electricidad', ?)`
        )
        .run(accountId).lastInsertRowid
    );
    expect(() => updateRealEstateExpenseConsumption(luzEntryId, { kwh: null, m3: 8.5 })).toThrow(
      /m3 belongs to gas/
    );
    updateRealEstateExpenseConsumption(luzEntryId, { kwh: 250, m3: null });
    const row = db.prepare(`SELECT kwh FROM expense_entries WHERE id = ?`).get(luzEntryId) as {
      kwh: number | null;
    };
    expect(row.kwh).toBe(250);

    db.prepare(`DELETE FROM expense_entries WHERE id IN (?, ?)`).run(gasEntryId, luzEntryId);
  });

  it("rejects negative values and unknown entries", () => {
    const accountId = ensureFixtureExpenseAccount();
    const entryId = insertFixtureEntry(accountId, null);
    expect(() => updateRealEstateExpenseConsumption(entryId, { kwh: -1, m3: null })).toThrow();
    expect(() => updateRealEstateExpenseConsumption(99999999, { kwh: 1, m3: null })).toThrow(
      /not found/
    );
    db.prepare(`DELETE FROM expense_entries WHERE id = ?`).run(entryId);
  });
});

describe("updateRealEstateExpenseBillMonth", () => {
  it("re-months an entry to the new bill month's month-end", () => {
    const accountId = ensureFixtureExpenseAccount();
    const entryId = insertFixtureEntry(accountId, null);

    updateRealEstateExpenseBillMonth(entryId, "2024-04");

    const row = db.prepare(`SELECT spent_on FROM expense_entries WHERE id = ?`).get(entryId) as {
      spent_on: string;
    };
    expect(row.spent_on).toBe("2024-04-30");

    db.prepare(`DELETE FROM expense_entries WHERE id = ?`).run(entryId);
  });

  it("rejects malformed months and unknown entries", () => {
    const accountId = ensureFixtureExpenseAccount();
    const entryId = insertFixtureEntry(accountId, null);
    expect(() => updateRealEstateExpenseBillMonth(entryId, "2024-4")).toThrow(/YYYY-MM/);
    expect(() => updateRealEstateExpenseBillMonth(99999999, "2024-04")).toThrow(/not found/);
    db.prepare(`DELETE FROM expense_entries WHERE id = ?`).run(entryId);
  });

  it("tolerates a linked purchase_key that no longer resolves to a gastos line", () => {
    const accountId = ensureFixtureExpenseAccount();
    const entryId = insertFixtureEntry(accountId, null);
    // A movement that is no gastos line: the link names a row, but not an eligible purchase.
    const dropMovement = fixtureMovement(990_286_001);
    insertBillLink(entryId, "checking-mv:990286001", "manual");

    updateRealEstateExpenseBillMonth(entryId, "2024-03");
    const row = db.prepare(`SELECT spent_on FROM expense_entries WHERE id = ?`).get(entryId) as {
      spent_on: string;
    };
    expect(row.spent_on).toBe("2024-03-31");

    db.prepare(`DELETE FROM expense_entries WHERE id = ?`).run(entryId);
    dropMovement();
  });
});

describe("deleteRealEstateExpenseEntry", () => {
  it("deletes the entry and cascades its link row", () => {
    const accountId = ensureFixtureExpenseAccount();
    const entryId = insertFixtureEntry(accountId, null);
    const dropMovement = fixtureMovement(990_286_002);
    insertBillLink(entryId, "checking-mv:990286002", "manual");

    deleteRealEstateExpenseEntry(entryId);

    expect(db.prepare(`SELECT 1 FROM expense_entries WHERE id = ?`).get(entryId)).toBeUndefined();
    expect(billLinkPurchaseKey(entryId)).toBeNull();
    dropMovement();
  });
});

describe("assignPurchaseToRealEstateExpense validation", () => {
  it("rejects unknown kinds", () => {
    expect(() =>
      assignPurchaseToRealEstateExpense({
        purchaseKey: "vitest:whatever",
        accountSlug: FIXTURE_ACCOUNT_SLUG,
        kind: "mortgage",
      })
    ).toThrow(/kind must be one of/);
  });

  it("rejects unknown expense accounts", () => {
    expect(() =>
      assignPurchaseToRealEstateExpense({
        purchaseKey: "vitest:whatever",
        accountSlug: "vitest_no_such_account",
        kind: "rent",
      })
    ).toThrow(/unknown real-estate expense account/);
  });
});

describe("listRealEstateUnlinkedPurchases", () => {
  it("excludes already-linked purchases and honors the q filter", () => {
    const accountId = ensureFixtureExpenseAccount();
    const vistaId = cartolaCashAccountIdOptional("cuenta_vista");
    expect(vistaId).not.toBeNull();
    // Two cartola purchases of its own on the cuenta vista; a bill links the first.
    const insertPurchase = (description: string, amount: number, idx: number) =>
      withFixtureFacts(
        db
          .prepare(
            `INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note)
             VALUES (?, ?, 'clp', '2099-06-10', ?)`
          )
          .run(
            vistaId,
            -amount,
            `import:cartola|2099-06|Agustinas|${description}|on:2099-06-10|amt:-${amount}|idx:${idx}`
          ).lastInsertRowid
      );
    const linkedId = insertPurchase("VITEST ZQX GAS", 30000, 9998821);
    const unlinkedId = insertPurchase("VITEST ZQX AGUA", 20000, 9998822);
    let entryId: number | null = null;
    try {
      const lines = loadGastosLinesForRealEstateMatching();
      const linkedKey = lines.find((l) => l.source === "checking" && l.statement_line_id === linkedId)?.purchase_key;
      const unlinkedKey = lines.find((l) => l.source === "checking" && l.statement_line_id === unlinkedId)?.purchase_key;
      expect(linkedKey).toBeDefined();
      expect(unlinkedKey).toBeDefined();
      entryId = insertFixtureEntry(accountId, null);
      insertBillLink(entryId, linkedKey!, "manual");

      const all = listRealEstateUnlinkedPurchases({ limit: 1000 });
      expect(all.some((p) => p.purchase_key === linkedKey)).toBe(false);
      expect(all.some((p) => p.purchase_key === unlinkedKey)).toBe(true);

      const filtered = listRealEstateUnlinkedPurchases({ q: "vitest zqx", limit: 1000 });
      expect(filtered.map((p) => [p.purchase_key, p.amount, p.purchase_month])).toEqual([
        [unlinkedKey, 20000, "2099-06"],
      ]);
    } finally {
      if (entryId != null) deleteRealEstateExpenseEntry(entryId);
      db.prepare(`DELETE FROM movements WHERE id IN (?, ?)`).run(linkedId, unlinkedId);
    }
  });
});

describe("assignPurchasesToRealEstateExpenses", () => {
  it("writes one bill per purchase, each from its purchase, all or none", () => {
    const accountId = ensureFixtureExpenseAccount();
    const linked = new Set((db.prepare(`SELECT purchase_key FROM ${BILL_LINKS_SQL}`).all() as { purchase_key: string }[]).map((r) => r.purchase_key));
    const [a, b] = loadGastosLinesForRealEstateMatching().filter((l) => !linked.has(l.purchase_key));
    expect(a && b).toBeTruthy();
    const count = () => (db.prepare(`SELECT COUNT(*) AS n FROM expense_entries WHERE expense_account_id = ?`).get(accountId) as { n: number }).n;
    const before = count();

    // A purchase named twice is refused, and nothing of the batch is written.
    expect(() =>
      assignPurchasesToRealEstateExpenses([
        { purchaseKey: a!.purchase_key, accountSlug: FIXTURE_ACCOUNT_SLUG, kind: "gas" },
        { purchaseKey: a!.purchase_key, accountSlug: FIXTURE_ACCOUNT_SLUG, kind: "gas" },
      ])
    ).toThrow(/already linked/);
    expect(count()).toBe(before);

    const out = assignPurchasesToRealEstateExpenses([
      { purchaseKey: a!.purchase_key, accountSlug: FIXTURE_ACCOUNT_SLUG, kind: "gas" },
      { purchaseKey: b!.purchase_key, accountSlug: FIXTURE_ACCOUNT_SLUG, kind: "gastos_comunes" },
    ]);
    expect(out).toHaveLength(2);
    expect(count()).toBe(before + 2);
    for (const [i, line] of [a!, b!].entries()) {
      const row = db.prepare(`SELECT ${minorAmountSql("amount_minor", "currency")} AS amount_clp, category FROM expense_entries WHERE id = ?`).get(out[i]!.expense_entry_id) as { amount_clp: number; category: string };
      expect(row.amount_clp).toBe(line.amount_clp);
      expect(row.category).toBe(i === 0 ? "gas" : "gastos_comunes");
      expect(billLinkPurchaseKey(out[i]!.expense_entry_id)).toBe(line.purchase_key);
    }
    for (const r of out) deleteRealEstateExpenseEntry(r.expense_entry_id);
  });

  it("a bill a pass writes links as auto and says so in its note", () => {
    ensureFixtureExpenseAccount();
    const linked = new Set((db.prepare(`SELECT purchase_key FROM ${BILL_LINKS_SQL}`).all() as { purchase_key: string }[]).map((r) => r.purchase_key));
    const line = loadGastosLinesForRealEstateMatching().find((l) => !linked.has(l.purchase_key))!;
    const [out] = assignPurchasesToRealEstateExpenses([
      { purchaseKey: line.purchase_key, accountSlug: FIXTURE_ACCOUNT_SLUG, kind: "contribuciones", automatic: true },
    ]);
    expect(out!.link.link_source).toBe("auto");
    const stored = db.prepare(`SELECT link_source FROM ${BILL_LINKS_SQL} WHERE expense_entry_id = ?`).get(out!.expense_entry_id);
    expect(stored).toEqual({ link_source: "auto" });
    const note = (db.prepare(`SELECT note FROM expense_entries WHERE id = ?`).get(out!.expense_entry_id) as { note: string }).note;
    expect(note.startsWith("Asignado automáticamente desde compra — ")).toBe(true);
    deleteRealEstateExpenseEntry(out!.expense_entry_id);
  });
});
