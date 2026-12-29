import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { minorAmountSql } from "./moneySql.js";
import { toMinorIn } from "./displayUnits.js";
import { rolledBack } from "./ingestReceiver.js";
import type { BrokerMovementsPayload } from "nw-tracker-contracts";
import { brokerCleanThrough } from "./brokerReadCoverage.js";
import { db } from "./db.js";
import {
  applyRacionalMovements,
  applyRacionalRead,
  markDuplicates,
  planRacionalMovement,
  planRacionalMovements,
  racionalComisionCrawlDue,
} from "./racionalMovementsImport.js";
import { racionalEquityAccountId } from "./brokerAdapter.js";
import type { RacionalPlannedMovement } from "./racionalMovementsImport.js";
import { brokerMovement } from "./test/brokerMovementFixtures.js";

/**
 * Duplicate detection has to survive how the ledger actually looks, which real data showed is
 * not one-row-per-feed-row: a purchase the app reports as a single line can exist as TWO ledger
 * rows that add up to it, and another can be recorded at a figure slightly off the feed's. Matching a single row by exact amount misses both and
 * would import a second copy of each.
 */
describe("racionalMovementsImport duplicate detection", () => {
  const created: number[] = [];

  afterEach(() => {
    for (const id of created.splice(0)) {
      db.prepare(`DELETE FROM movements WHERE id = ?`).run(id);
    }
  });

  function twoAccounts(): { from: number; to: number } {
    const rows = db.prepare(`SELECT id FROM accounts ORDER BY id LIMIT 2`).all() as { id: number }[];
    if (rows.length < 2) throw new Error("need two accounts in the test DB");
    return { from: rows[0]!.id, to: rows[1]!.id };
  }

  function seedTransfer(from: number, to: number, amount: number, day = "2097-03-05"): number {
    db.prepare(
      `INSERT INTO movements (from_account_id, to_account_id, amount_minor, currency, occurred_on, note)
       VALUES (?, ?, ?, 'usd', ?, 'vitest-racional')`
    ).run(from, to, toMinorIn(amount, "usd"), day);
    const id = (db.prepare(`SELECT last_insert_rowid() AS id`).get() as { id: number }).id;
    created.push(id);
    return id;
  }

  /** A planned buy with the accounts overridden, so the test needs no real Racional wiring. */
  function plannedBuy(from: number, to: number, amount: number, day = "2097-03-05"): RacionalPlannedMovement {
    const source = brokerMovement({
      kind: "buy",
      title: "Compra VEA",
      occurred_on: day,
      amount,
      currency: "usd",
      ticker: "VEA",
      units: "1.00000000",
      price: 1,
      order_id: "TEST",
    });
    return {
      source,
      from_account_id: from,
      to_account_id: to,
      account_id: null,
      amount,
      currency: "usd",
      units_delta: "1.00000000",
      flow_kind: "stock_buy",
      note: "vitest",
      duplicate_of: null,
      requires_manual: null,
      conflict: null,
      blocked: null,
    };
  }

  it("treats a purchase split across several ledger rows as already imported", () => {
    const { from, to } = twoAccounts();
    const first = seedTransfer(from, to, 200.25);
    seedTransfer(from, to, 50.10); // 200.25 + 50.10 = 250.35

    const [marked] = markDuplicates([plannedBuy(from, to, 250.35)]);
    expect(marked!.duplicate_of).toBe(first);
    expect(marked!.requires_manual).toBeNull();
  });

  it("flags a near-miss as a conflict instead of importing a second copy", () => {
    const { from, to } = twoAccounts();
    const existing = seedTransfer(from, to, 40.15, "2097-03-26");

    const [marked] = markDuplicates([plannedBuy(from, to, 39.55, "2097-03-26")]);
    expect(marked!.duplicate_of).toBeNull();
    // A conflict, not `requires_manual`: the ledger and the feed disagree about one movement,
    // which is a data error that must fail the step (a gross-booked dividend once
    // sat as an «ok» log line for four days as a requires_manual).
    expect(marked!.requires_manual).toBeNull();
    expect(marked!.conflict).toMatch(/totalling 40\.15 usd vs the feed's 39\.55/);
    expect(marked!.conflict).toContain(String(existing));
  });

  it("leaves a genuinely new movement importable", () => {
    const { from, to } = twoAccounts();
    const [marked] = markDuplicates([plannedBuy(from, to, 999.99, "2097-04-17")]);
    expect(marked!.duplicate_of).toBeNull();
    expect(marked!.requires_manual).toBeNull();
  });

});

describe("racional portafolio comisión (cash_fee)", () => {
  function ensureCashAccount(importKey: string, name: string): { id: number; cleanup: () => void } {
    const existing = db.prepare(`SELECT id FROM accounts WHERE import_key = ?`).get(importKey) as
      | { id: number }
      | undefined;
    if (existing) return { id: existing.id, cleanup: () => {} };
    const group = db.prepare(`SELECT id FROM asset_groups ORDER BY id LIMIT 1`).get() as {
      id: number;
    };
    const id = Number(
      db
        .prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, ?, ?, ?)`)
        .run(group.id, name, importKey, importKey).lastInsertRowid
    );
    return { id, cleanup: () => db.prepare(`DELETE FROM accounts WHERE id = ?`).run(id) };
  }

  /** Synthetic caja leaf + account (matches `portfolioCajaClpAccountId`'s GLOB). */
  function createCaja(): { accountId: number; cleanup: () => void } {
    const leafId = Number(
      db
        .prepare(`INSERT INTO asset_groups (slug, label, sort_order) VALUES (?, 'vitest caja', 9999)`)
        .run("brokerage_cash__caja_vitest__clp").lastInsertRowid
    );
    const accountId = Number(
      db
        .prepare(
          `INSERT INTO accounts (asset_group_id, name, notes, import_key)
           VALUES (?, 'vitest Caja IPSA', 'vitest-caja', 'vitest-caja-racional')`
        )
        .run(leafId).lastInsertRowid
    );
    return {
      accountId,
      cleanup: () => {
        db.prepare(`DELETE FROM movements WHERE account_id = ?`).run(accountId);
        db.prepare(`DELETE FROM accounts WHERE id = ?`).run(accountId);
        db.prepare(`DELETE FROM asset_groups WHERE id = ?`).run(leafId);
      },
    };
  }

  const feeMovement = () =>
    brokerMovement({ kind: "fee", title: "Comisión", occurred_on: "2026-08-18", amount: 2480, currency: "clp" });

  it("routes a CLP comisión to the portafolio caja as a cash_fee cost", () => {
    const clp = ensureCashAccount("import:panel|kind=clp|key=clp", "vitest Racional CLP");
    const caja = createCaja();
    try {
      const planned = planRacionalMovement(feeMovement());
      expect(planned).toMatchObject({
        account_id: caja.accountId,
        amount: -2480,
        currency: "clp",
        flow_kind: "cash_fee",
        requires_manual: null,
      });
    } finally {
      caja.cleanup();
      clp.cleanup();
    }
  });

  it("refuses to guess when no single caja exists", () => {
    const clp = ensureCashAccount("import:panel|kind=clp|key=clp", "vitest Racional CLP");
    try {
      const planned = planRacionalMovement(feeMovement());
      expect(planned.held ?? "").toContain("caja");
      expect(planned.flow_kind).toBe("cash_fee");
    } finally {
      clp.cleanup();
    }
  });

  it("marks an already-imported comisión as a duplicate (single-leg dedupe)", () => {
    const clp = ensureCashAccount("import:panel|kind=clp|key=clp", "vitest Racional CLP");
    const caja = createCaja();
    try {
      const existing = Number(
        db
          .prepare(
            `INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note, flow_kind)
             VALUES (?, -2480, 'clp', '2026-08-18', 'vitest-racional', 'cash_fee')`
          )
          .run(caja.accountId).lastInsertRowid
      );
      const [marked] = markDuplicates([planRacionalMovement(feeMovement())]);
      expect(marked!.duplicate_of).toBe(existing);
    } finally {
      caja.cleanup();
      clp.cleanup();
    }
  });

  it("nudges a crawl from the 20th while the month's comisión is missing", () => {
    const caja = createCaja();
    try {
      db.prepare(
        `INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note)
         VALUES (?, 10000, 'clp', '2020-01-05', 'vitest-caja-seed')`
      ).run(caja.accountId);

      expect(racionalComisionCrawlDue("2099-05-25").due).toBe(true);
      expect(racionalComisionCrawlDue("2099-05-15").due).toBe(false);

      db.prepare(
        `INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note, flow_kind)
         VALUES (?, -2480, 'clp', '2099-05-18', 'vitest-racional', 'cash_fee')`
      ).run(caja.accountId);
      expect(racionalComisionCrawlDue("2099-05-25").due).toBe(false);
    } finally {
      caja.cleanup();
    }
  });

  it("is never due without a caja account", () => {
    expect(racionalComisionCrawlDue("2099-05-25").due).toBe(false);
  });
});

/**
 * 2026-09-26: the crawl staged a buy it could not open (no units, no id). It was long since in
 * the ledger, yet planning threw before duplicate detection ran — and since staged files are
 * never archived, that one row failed every night's import, the later files and the dividends
 * pass with it. The rules now: dedupe first, fail only a row that would be written, isolate the
 * failure to its file, and never move the watermark back.
 */
describe("racional reads — incomplete rows, read isolation, coverage", () => {
  const TICKER = "VTRACBUY";
  let usd: { id: number; cleanup: () => void };
  let equity: number;
  let coverageBefore: { clean_through: string; updated_at: string } | undefined;

  beforeEach(() => {
    const existing = db.prepare(`SELECT id FROM accounts WHERE import_key = 'import:panel|kind=usd|key=usd'`).get() as
      | { id: number }
      | undefined;
    const group = db.prepare(`SELECT id FROM asset_groups ORDER BY id LIMIT 1`).get() as { id: number };
    if (existing) {
      usd = { id: existing.id, cleanup: () => {} };
    } else {
      const id = Number(
        db
          .prepare(
            `INSERT INTO accounts (asset_group_id, name, notes, import_key)
             VALUES (?, 'vitest Racional USD', 'vitest:racional-import', 'import:panel|kind=usd|key=usd')`
          )
          .run(group.id).lastInsertRowid
      );
      usd = { id, cleanup: () => db.prepare(`DELETE FROM accounts WHERE id = ?`).run(id) };
    }
    equity = Number(
      db
        .prepare(
          `INSERT INTO accounts (asset_group_id, name, notes, import_key, equity_ticker)
           VALUES (?, 'vitest VTRACBUY', 'vitest:racional-import', 'vitest:racional-import|VTRACBUY', ?)`
        )
        .run(group.id, TICKER).lastInsertRowid
    );
    coverageBefore = db.prepare(`SELECT clean_through, updated_at FROM broker_read_coverage WHERE broker = 'racional'`).get() as
      | { clean_through: string; updated_at: string }
      | undefined;
    db.prepare(`DELETE FROM broker_read_coverage WHERE broker = 'racional'`).run();
  });

  afterEach(() => {
    db.prepare(
      `DELETE FROM movement_dividend_details WHERE movement_id IN (
         SELECT id FROM movements WHERE occurred_on LIKE '2097-07-%'
           AND (account_id IN (?, ?) OR from_account_id IN (?, ?) OR to_account_id IN (?, ?)))`
    ).run(usd.id, equity, usd.id, equity, usd.id, equity);
    db.prepare(
      `DELETE FROM movements WHERE occurred_on LIKE '2097-07-%'
         AND (account_id IN (?, ?) OR from_account_id IN (?, ?) OR to_account_id IN (?, ?))`
    ).run(usd.id, equity, usd.id, equity, usd.id, equity);
    // What a read could not book waits in its own table, which no account deletes.
    db.prepare(`DELETE FROM broker_unbooked_cash WHERE broker = 'racional' AND occurred_on LIKE '2097-07-%'`).run();
    db.prepare(`DELETE FROM accounts WHERE id = ?`).run(equity);
    usd.cleanup();
    db.prepare(`DELETE FROM broker_read_coverage WHERE broker = 'racional'`).run();
    if (coverageBefore) {
      db.prepare(`INSERT INTO broker_read_coverage (broker, clean_through, updated_at) VALUES ('racional', ?, ?)`).run(
        coverageBefore.clean_through,
        coverageBefore.updated_at
      );
    }
  });

  /** A buy the crawl listed but could not open: no share count. */
  const unopenedBuy = brokerMovement({
    kind: "buy",
    title: `Compra ${TICKER}`,
    occurred_on: "2097-07-01",
    amount: 1234.56,
    currency: "usd",
    ticker: TICKER,
    incomplete: "share count unknown — the crawl could not open its detail view (not among the 10 rendered rows)",
  });
  const interest = (ymd: string, amount: number) =>
    brokerMovement({ kind: "interest", title: "Intereses", occurred_on: ymd, amount, currency: "usd" });
  const read = (readAt: string, movements: BrokerMovementsPayload["movements"], write = true) => {
    const send = () => applyRacionalRead({ broker: "racional", read_at: readAt, movements }, `movements-${readAt}.json`);
    return write ? send() : rolledBack(send);
  };

  function seedBuy(): number {
    return Number(
      db
        .prepare(
          `INSERT INTO movements (from_account_id, to_account_id, amount_minor, currency, occurred_on, note, units_delta, flow_kind)
           VALUES (?, ?, 123456, 'usd', '2097-07-01', 'vitest-racional-import', '3.5', 'stock_buy')`
        )
        .run(usd.id, equity).lastInsertRowid
    );
  }

  function seedDividend(): number {
    return Number(
      db
        .prepare(
          `INSERT INTO movements (from_account_id, to_account_id, amount_minor, currency, occurred_on, note, flow_kind)
           VALUES (?, ?, 85, 'usd', '2097-07-03', 'vitest-racional-import', 'dividend_payout')`
        )
        .run(equity, usd.id).lastInsertRowid
    );
  }

  const interestOn = (ymd: string) =>
    db
      .prepare(`SELECT ${minorAmountSql("amount_minor", "currency")} AS amount FROM movements WHERE account_id = ? AND occurred_on = ? AND flow_kind = 'savings_earnings'`)
      .all(usd.id, ymd);

  it("plans an unopened buy the ledger already holds as already present", () => {
    const existing = seedBuy();
    const planned = planRacionalMovements([unopenedBuy]).planned;
    expect(planned).toHaveLength(1);
    expect(planned[0]).toMatchObject({ duplicate_of: existing, blocked: null, conflict: null });
  });

  it("a row that cannot be written sets aside its whole day, and the read covers nothing; the other days and a later read are written", () => {
    const list = (movements: Parameters<typeof read>[1]) => read("2097-07-02T01:00:00.000Z", movements);
    const first = list([interest("2097-07-02", 0.03), unopenedBuy, interest("2097-07-01", 0.05)]);
    expect(first).toMatchObject({
      problems: [],
      movements_blocked: true,
      clean: false,
      clean_through: null,
      inserted: 1,
      set_aside: [{ occurred_on: "2097-07-01", kind: "buy", reason: expect.stringMatching(/^share count unknown .* no ledger movement matches it$/) as string }],
    });
    expect(first.movements.map((m) => m.state)).toEqual(["new", "blocked", "set_aside"]);
    expect(interestOn("2097-07-02")).toHaveLength(1);
    expect(interestOn("2097-07-01")).toEqual([]);
    // Opened by the next crawl: the day is whole, and all of it is written.
    const opened = list([interest("2097-07-02", 0.03), { ...unopenedBuy, units: "3.5", incomplete: null }, interest("2097-07-01", 0.05)]);
    expect(opened).toMatchObject({ problems: [], movements_blocked: false, clean: true, inserted: 2, duplicates: 1 });
    db.prepare(`DELETE FROM broker_read_coverage WHERE broker = 'racional'`).run();
  });

  it("two trades of one instrument on one day, written while another day waits, are on file when the read is sent again", () => {
    const buy = (amount: number, units: string, at: string) => ({ ...unopenedBuy, occurred_on: "2097-07-02", occurred_at: `2097-07-02T${at}:00.000Z`, amount, units, incomplete: null });
    const list = () => read("2097-07-02T01:00:00.000Z", [buy(100, "1", "15:00"), buy(250.5, "2.5", "16:00"), unopenedBuy]);
    expect(list()).toMatchObject({ problems: [], inserted: 2 });
    expect(list()).toMatchObject({ problems: [], inserted: 0, duplicates: 2 });
  });

  it("two equal trades of one day with one on file: the other is a problem, never taken for the same", () => {
    seedBuy();
    const buy = { ...unopenedBuy, units: "3.5", incomplete: null };
    const { movements, problems } = read("2097-07-02T01:00:00.000Z", [buy, { ...buy }]);
    expect(movements.map((m) => m.state)).toEqual(["duplicate", "conflict"]);
    expect(problems).toHaveLength(1);
  });

  it("writes nothing new of a day the read says it does not carry whole", () => {
    const rows = [interest("2097-07-02", 0.03), interest("2097-07-01", 0.05)];
    const send = (partial_days?: string[]) => applyRacionalRead({ broker: "racional", read_at: "2097-07-02T01:00:00.000Z", movements: rows, partial_days }, "movements-vitest-partial.json");
    expect(send(["2097-07-01"])).toMatchObject({ problems: [], movements_blocked: true, clean: false, clean_through: null, inserted: 1 });
    expect(interestOn("2097-07-01")).toEqual([]);
    expect(send()).toMatchObject({ clean: true, inserted: 1, duplicates: 1 });
  });

  it("a later read applies while an older one has a row set aside", () => {
    expect(read("2097-07-02T01:00:00.000Z", [unopenedBuy])).toMatchObject({ clean: false, inserted: 0 });

    const later = read("2097-07-03T01:00:00.000Z", [interest("2097-07-02", 0.07)]);
    expect(later).toMatchObject({ clean: true, problems: [], inserted: 1 });
    expect(interestOn("2097-07-02")).toEqual([{ amount: 0.07 }]);
    expect(brokerCleanThrough("racional")).toBe("2097-07-03T01:00:00.000Z");
    // Sent again: everything is already there.
    expect(read("2097-07-03T01:00:00.000Z", [interest("2097-07-02", 0.07)])).toMatchObject({
      inserted: 0,
      duplicates: 1,
      clean: true,
    });
  });

  it("moves the coverage forward only", () => {
    seedBuy(); // the unopened buy is in the ledger: the reads below are clean
    read("2097-07-05T01:00:00.000Z", [unopenedBuy]);
    read("2097-07-04T01:00:00.000Z", []); // an older quiet read arriving late
    expect(brokerCleanThrough("racional")).toBe("2097-07-05T01:00:00.000Z");
    // Report only covers nothing.
    expect(read("2097-07-10T01:00:00.000Z", [], false)).toMatchObject({ clean: true });
    expect(brokerCleanThrough("racional")).toBe("2097-07-05T01:00:00.000Z");
  });

  it("a corporate event waits for its split, the other rows are written, and the read sent again after the split is clean", () => {
    const event = brokerMovement({ kind: "corporate_action", title: "Evento Corporativo", occurred_on: "2097-07-06", amount: 1, currency: "usd" });
    const list = () => read("2097-07-06T01:00:00.000Z", [interest("2097-07-06", 0.02), event]);
    const first = list();
    expect(first).toMatchObject({ clean: false, problems: [], movements_blocked: false, inserted: 1, waiting: [{ occurred_on: "2097-07-06", kind: "corporate_action" }] });
    expect(first.held).toBeUndefined();
    db.prepare(
      `INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note, units_delta, flow_kind)
       VALUES (?, 0, 'usd', '2097-07-05', 'vitest-racional-import', 7, 'stock_split')`
    ).run(equity);
    const second = list();
    expect(second).toMatchObject({ clean: true, inserted: 0 });
    expect(second.waiting).toBeUndefined();
    expect(interestOn("2097-07-06")).toHaveLength(1);
  });

  it("recognises a corporate event as the split recorded on the ledger near its day", () => {
    const split = Number(
      db
        .prepare(
          `INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note, units_delta, flow_kind)
           VALUES (?, 0, 'usd', '2097-07-05', 'vitest-racional-import', 7, 'stock_split')`
        )
        .run(equity).lastInsertRowid
    );
    const event = brokerMovement({ kind: "corporate_action", title: "Evento Corporativo", occurred_on: "2097-07-06", amount: 1, currency: "usd" });
    expect(planRacionalMovements([event]).planned[0]).toMatchObject({ duplicate_of: split, blocked: null });
    const out = read("2097-07-06T01:00:00.000Z", [interest("2097-07-06", 0.02), event]);
    expect(out.problems).toEqual([]);
    expect(interestOn("2097-07-06")).toHaveLength(1);
  });

  it("writes a dividend row's own breakdown with it, once", () => {
    const dividendRow = brokerMovement({
      kind: "dividend",
      title: `Dividendo ${TICKER}`,
      occurred_on: "2097-07-03",
      amount: 0.85,
      currency: "usd",
      ticker: TICKER,
      dividend: {
        id: "vitest-racional-dividend-1",
        asset_id: TICKER,
        gross: 1,
        withholding: 0.15,
        net: 0.85,
        execution_date: "2097-07-03T15:00:00.000Z",
        is_interest: false,
      },
    });
    const first = read("2097-07-04T01:00:00.000Z", [dividendRow]);
    expect(first).toMatchObject({ problems: [], clean: true, inserted: 1, breakdowns_written: 1 });
    const detail = db
      .prepare(
        `SELECT ${minorAmountSql("d.gross_amount_minor", "d.currency")} AS gross_amount,
                ${minorAmountSql("d.withholding_amount_minor", "d.currency")} AS withholding_amount, d.currency, d.withholding_jurisdiction, d.pay_date, d.broker_event_id
           FROM movement_dividend_details d JOIN movements m ON m.id = d.movement_id
          WHERE m.from_account_id = ? AND m.to_account_id = ? AND m.flow_kind = 'dividend_payout' AND m.occurred_on = '2097-07-03'`
      )
      .all(equity, usd.id);
    expect(detail).toEqual([
      { gross_amount: 1, withholding_amount: 0.15, currency: "usd", withholding_jurisdiction: "US", pay_date: "2097-07-03", broker_event_id: "vitest-racional-dividend-1" },
    ]);
    // Sent again: the movement and its breakdown are already there.
    expect(read("2097-07-04T01:00:00.000Z", [dividendRow])).toMatchObject({ problems: [], inserted: 0, duplicates: 1, breakdowns_written: 0 });
  });

  it("recognises a row without its instrument by the cash leg alone, and never guesses between two", () => {
    const dividendRow = brokerMovement({
      kind: "dividend",
      title: "Dividendo",
      occurred_on: "2097-07-03",
      amount: 0.85,
      currency: "usd",
      incomplete: "paying instrument unknown — the crawl could not open its detail view (not among the 10 rendered rows)",
    });
    expect(planRacionalMovements([dividendRow]).planned[0]!.blocked).toMatch(/^paying instrument unknown/);
    const first = seedDividend();
    expect(planRacionalMovements([dividendRow]).planned[0]).toMatchObject({ duplicate_of: first, blocked: null });
    seedDividend(); // a second same-day credit of the same amount: which one would it be?
    expect(planRacionalMovements([dividendRow]).planned[0]!.blocked).toMatch(/^paying instrument unknown/);

    // A buy whose title names no ticker knows only the cash it spent.
    const buy = { ...unopenedBuy, title: "Compra", ticker: null, incomplete: "share count and instrument unknown — the crawl could not open its detail view" };
    expect(planRacionalMovements([buy]).planned[0]!.blocked).toMatch(/^share count and instrument unknown/);
    const existing = seedBuy();
    expect(planRacionalMovements([buy]).planned[0]).toMatchObject({ duplicate_of: existing, blocked: null });
  });
});

/**
 * A liquidated «Portafolio IPSA» (an ETF account plus its caja): Racional
 * lists it as one «Retiro» row; the crawl now reads the positions sold and the caja's pesos
 * from its detail view and ingest decodes them as one `sell` per position plus a
 * `portfolio_cash_withdrawal` — the mirror of the buy (`stock_buy` wallet → ETF, transfer
 * wallet → caja). Until then the row was set aside as a bank withdrawal and the cursor moved
 * past it. Synthetic amounts; the shape is the real one.
 */
describe("racional cash in and out the ledger already holds", () => {
  const made: { accounts: number[]; movements: number[] } = { accounts: [], movements: [] };

  function account(importKey: string, name: string): number {
    const existing = db.prepare(`SELECT id FROM accounts WHERE import_key = ?`).get(importKey) as { id: number } | undefined;
    if (existing) return existing.id;
    const group = db.prepare(`SELECT id FROM asset_groups ORDER BY id LIMIT 1`).get() as { id: number };
    const id = Number(
      db.prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, ?, 'vitest-cash', ?)`).run(group.id, name, importKey)
        .lastInsertRowid
    );
    made.accounts.push(id);
    return id;
  }

  function seed(row: { from?: number; to?: number; account?: number; amount: number; currency: string; counter?: [number, string]; day: string }): number {
    const id = Number(
      db
        .prepare(
          `INSERT INTO movements (account_id, from_account_id, to_account_id, amount_minor, currency, counter_amount_minor, counter_currency, occurred_on, note)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'vitest-racional-cash')`
        )
        .run(row.account ?? null, row.from ?? null, row.to ?? null, toMinorIn(row.amount, row.currency), row.currency, row.counter ? toMinorIn(row.counter[0], row.counter[1]) : null, row.counter?.[1] ?? null, row.day)
        .lastInsertRowid
    );
    made.movements.push(id);
    return id;
  }

  let clp: number;
  let usd: number;
  let bank: number;
  beforeEach(() => {
    clp = account("import:panel|kind=clp|key=clp", "vitest Racional CLP");
    usd = account("import:panel|kind=usd|key=usd", "vitest Racional USD");
    bank = account("vitest-racional-cash|bank", "vitest checking");
  });
  afterEach(() => {
    for (const id of made.movements.splice(0)) db.prepare(`DELETE FROM movements WHERE id = ?`).run(id);
    for (const id of made.accounts.splice(0)) db.prepare(`DELETE FROM accounts WHERE id = ?`).run(id);
  });

  const plan = (kind: "deposit" | "withdrawal", amount: number, currency: "clp" | "usd", day: string) => // convention-ok: Racional lists amounts in pesos or dollars only
    planRacionalMovements([brokerMovement({ kind, title: kind === "deposit" ? "Depósito" : "Retiro", occurred_on: day, amount, currency })]).planned[0]!;

  it("recognises a bank deposit the mails booked as a transfer into Racional", () => {
    const id = seed({ from: bank, to: clp, amount: 750_000, currency: "clp", day: "2097-09-22" });
    expect(plan("deposit", 750_000, "clp", "2097-09-22")).toMatchObject({ duplicate_of: id, requires_manual: null });
  });

  it("recognises a dollar «Depósito» as the pesos → dollars conversion, by its dollar leg", () => {
    const id = seed({ from: clp, to: usd, amount: 3_000_000, currency: "clp", counter: [3_012.34, "usd"], day: "2097-10-22" });
    expect(plan("deposit", 3_012.34, "usd", "2097-10-22")).toMatchObject({ duplicate_of: id, requires_manual: null });
  });

  it("recognises a Retiro the ledger holds as a transfer out to the bank", () => {
    const id = seed({ from: clp, to: bank, amount: 500_000, currency: "clp", day: "2097-11-03" });
    expect(plan("withdrawal", 500_000, "clp", "2097-11-03")).toMatchObject({ duplicate_of: id, requires_manual: null });
  });

  it("stays manual with no match, a match the other way, or two matches", () => {
    expect(plan("deposit", 123_456, "clp", "2097-12-01").requires_manual).toMatch(/mirror-pairs/);
    // Money out of Racional on that day is not the deposit.
    seed({ from: clp, to: bank, amount: 200_000, currency: "clp", day: "2097-12-02" });
    expect(plan("deposit", 200_000, "clp", "2097-12-02").requires_manual).toMatch(/mirror-pairs/);
    // Two same-day transfers of the amount: which one is it?
    seed({ from: bank, to: clp, amount: 300_000, currency: "clp", day: "2097-12-03" });
    seed({ from: bank, to: clp, amount: 300_000, currency: "clp", day: "2097-12-03" });
    const twice = plan("deposit", 300_000, "clp", "2097-12-03");
    expect(twice.duplicate_of).toBeNull();
    expect(twice.requires_manual).toMatch(/mirror-pairs/);
  });

  it("claims each ledger row once: a second same-day deposit of the amount stays manual", () => {
    const id = seed({ from: bank, to: clp, amount: 1_000_000, currency: "clp", day: "2097-12-04" });
    const deposit = brokerMovement({ kind: "deposit", title: "Depósito", occurred_on: "2097-12-04", amount: 1_000_000, currency: "clp" });
    const [first, second] = planRacionalMovements([deposit, { ...deposit }]).planned;
    expect([first!.duplicate_of, second!.duplicate_of].filter((d) => d != null)).toEqual([id]);
    expect([first, second].filter((p) => p!.duplicate_of == null)[0]!.requires_manual).toMatch(/mirror-pairs/);
  });
});

describe("racional portfolio liquidation («Retiro» with sold amounts)", () => {
  const TICKER = "VTIPSA";
  let clp: { id: number; cleanup: () => void };
  let caja: { accountId: number; cleanup: () => void };
  let equity: number;

  function ensureCashAccount(importKey: string, name: string): { id: number; cleanup: () => void } {
    const existing = db.prepare(`SELECT id FROM accounts WHERE import_key = ?`).get(importKey) as { id: number } | undefined;
    if (existing) return { id: existing.id, cleanup: () => {} };
    const group = db.prepare(`SELECT id FROM asset_groups ORDER BY id LIMIT 1`).get() as { id: number };
    const id = Number(
      db.prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, ?, ?, ?)`).run(group.id, name, importKey, importKey)
        .lastInsertRowid
    );
    return { id, cleanup: () => db.prepare(`DELETE FROM accounts WHERE id = ?`).run(id) };
  }

  function createCaja(suffix = ""): { accountId: number; cleanup: () => void } {
    const leafId = Number(
      db.prepare(`INSERT INTO asset_groups (slug, label, sort_order) VALUES (?, 'vitest caja', 9999)`).run(`brokerage_cash__caja_vitest_liq${suffix}__clp`)
        .lastInsertRowid
    );
    const accountId = Number(
      db
        .prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, 'vitest Caja IPSA', 'vitest-caja', ?)`)
        .run(leafId, `vitest-caja-racional-liq${suffix}`).lastInsertRowid
    );
    return {
      accountId,
      cleanup: () => {
        db.prepare(`DELETE FROM accounts WHERE id = ?`).run(accountId);
        db.prepare(`DELETE FROM asset_groups WHERE id = ?`).run(leafId);
      },
    };
  }

  beforeEach(() => {
    clp = ensureCashAccount("import:panel|kind=clp|key=clp", "vitest Racional CLP");
    caja = createCaja();
    const group = db.prepare(`SELECT id FROM asset_groups ORDER BY id LIMIT 1`).get() as { id: number };
    // The app keys the Chilean ETF on its Yahoo symbol; Racional prints the bare Bolsa one.
    equity = Number(
      db
        .prepare(
          `INSERT INTO accounts (asset_group_id, name, notes, import_key, equity_ticker)
           VALUES (?, 'vitest VTIPSA', 'vitest:racional-liq', 'vitest:racional-liq|VTIPSA', ?)`
        )
        .run(group.id, `${TICKER}.SN`).lastInsertRowid
    );
  });

  afterEach(() => {
    const ids = [clp.id, caja.accountId, equity];
    db.prepare(
      `DELETE FROM movements WHERE (account_id IN (?, ?, ?) OR from_account_id IN (?, ?, ?) OR to_account_id IN (?, ?, ?))
         AND (note LIKE 'vitest-%' OR note LIKE 'Racional Retiro%')`
    ).run(...ids, ...ids, ...ids);
    db.prepare(`DELETE FROM accounts WHERE id = ?`).run(equity);
    caja.cleanup();
    clp.cleanup();
  });

  const sell = brokerMovement({
    kind: "sell",
    title: `Retiro · venta ${TICKER}`,
    occurred_on: "2097-03-13",
    amount: 2_600_000,
    currency: "clp",
    ticker: TICKER,
    units: "2000",
    price: 1300,
    movement_id: "2097-03-12|withdrawal|2640000#sell:VTIPSA",
  });
  const cajaOut = brokerMovement({
    kind: "portfolio_cash_withdrawal",
    title: "Retiro · caja",
    occurred_on: "2097-03-13",
    amount: 40_000,
    currency: "clp",
    movement_id: "2097-03-12|withdrawal|2640000#caja",
  });

  it("resolves Racional's bare Chilean symbol to the .SN account, and never guesses between two", () => {
    expect(racionalEquityAccountId(TICKER)).toBe(equity);
    expect(racionalEquityAccountId(`${TICKER}.SN`)).toBe(equity);
    expect(() => racionalEquityAccountId("VTNOPE")).toThrow(/found 0/);
  });

  it("plans the sell as stock_sell ETF → Racional CLP with its units and the caja as a transfer caja → Racional CLP", () => {
    const { planned } = planRacionalMovements([sell, cajaOut]);
    expect(planned.map((p) => p.source.kind)).toEqual(["sell", "portfolio_cash_withdrawal"]);
    expect(planned[0]).toMatchObject({
      from_account_id: equity,
      to_account_id: clp.id,
      amount: 2_600_000,
      currency: "clp",
      units_delta: "2000",
      flow_kind: "stock_sell",
      note: `Racional Retiro · venta ${TICKER} · 2000 @ $1300`,
      duplicate_of: null,
      requires_manual: null,
      conflict: null,
      blocked: null,
    });
    expect(planned[1]).toMatchObject({
      from_account_id: caja.accountId,
      to_account_id: clp.id,
      account_id: null,
      amount: 40_000,
      currency: "clp",
      units_delta: null,
      flow_kind: null,
      duplicate_of: null,
      requires_manual: null,
      blocked: null,
    });
  });

  it("writes both rows once, recognises them on a re-read, and empties the caja so the comisión nudge stops", () => {
    // The caja held the money the portfolio's buy put there (minus fees); the nudge runs while it does.
    db.prepare(`INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note) VALUES (?, 40000, 'clp', '2020-01-05', 'vitest-caja-seed')`).run(
      caja.accountId
    );
    expect(racionalComisionCrawlDue("2099-05-25").due).toBe(true);

    const first = applyRacionalMovements(planRacionalMovements([sell, cajaOut]), "movements-vitest-liq.json");
    expect(first.inserted).toBe(2);
    const rows = db
      .prepare(
        `SELECT from_account_id, to_account_id, ${minorAmountSql("amount_minor", "currency")} AS amount, units_delta, flow_kind FROM movements
         WHERE occurred_on = '2097-03-13' AND to_account_id = ? ORDER BY ${minorAmountSql("amount_minor", "currency")} DESC`
      )
      .all(clp.id);
    expect(rows).toEqual([
      { from_account_id: equity, to_account_id: clp.id, amount: 2_600_000, units_delta: 2000, flow_kind: "stock_sell" },
      { from_account_id: caja.accountId, to_account_id: clp.id, amount: 40_000, units_delta: null, flow_kind: null },
    ]);
    // The money left the caja: nothing to charge a comisión to any more.
    expect(racionalComisionCrawlDue("2099-05-25").due).toBe(false);

    // The row is re-read once the money lands (its class changes, and a cursor the crawl cannot
    // find re-stages the window): the day-sum dedupe sees both rows and writes nothing.
    const again = planRacionalMovements([sell, cajaOut]);
    expect(again.planned.map((p) => p.duplicate_of != null)).toEqual([true, true]);
    expect(applyRacionalMovements(again, "movements-vitest-liq-2.json").inserted).toBe(0);
  });

  it("records a row's own instant as its flow's event time; a dateless row records none", () => {
    const timed = { ...sell, occurred_at: "2097-03-13T14:32:05.000-03:00" };
    applyRacionalMovements(planRacionalMovements([timed, cajaOut]), "movements-vitest-liq-time.json");
    const eventTime = (amount: number) =>
      (
        db
          .prepare(
            `SELECT e.occurred_at, e.source FROM movements m JOIN flow_event_times e ON e.flow_id = m.flow_id
             WHERE m.occurred_on = '2097-03-13' AND m.to_account_id = ? AND ${minorAmountSql("m.amount_minor", "m.currency")} = ?`
          )
          .get(clp.id, amount) as { occurred_at: string; source: string } | undefined
      ) ?? null;
    expect(eventTime(2_600_000)).toEqual({ occurred_at: "2097-03-13T17:32:05.000Z", source: "racional_movements" });
    expect(eventTime(40_000)).toBeNull();
  });

  it("recognises a liquidation booked by hand as already present", () => {
    // The real one was booked by hand as a stock_sell and a caja transfer before the importer could.
    const sold = Number(
      db
        .prepare(
          `INSERT INTO movements (from_account_id, to_account_id, amount_minor, currency, occurred_on, note, units_delta, flow_kind)
           VALUES (?, ?, 2600000, 'clp', '2097-03-13', 'vitest-hand-sell', 2000, 'stock_sell')`
        )
        .run(equity, clp.id).lastInsertRowid
    );
    const cajaRow = Number(
      db.prepare(`INSERT INTO movements (from_account_id, to_account_id, amount_minor, currency, occurred_on, note) VALUES (?, ?, 40000, 'clp', '2097-03-13', 'vitest-hand-caja')`).run(caja.accountId, clp.id).lastInsertRowid
    );
    const { planned } = planRacionalMovements([sell, cajaOut]);
    expect(planned.map((p) => ({ duplicate_of: p.duplicate_of, conflict: p.conflict }))).toEqual([
      { duplicate_of: sold, conflict: null },
      { duplicate_of: cajaRow, conflict: null },
    ]);
  });

  it("keeps a plain bank Retiro manual, and blocks one the crawl never opened", () => {
    const bank = brokerMovement({ kind: "withdrawal", title: "Retiro", occurred_on: "2097-03-14", amount: 1_000_000, currency: "clp" });
    const [plain] = planRacionalMovements([bank]).planned;
    expect(plain).toMatchObject({ account_id: clp.id, amount: -1_000_000, blocked: null });
    expect(plain!.requires_manual).toMatch(/mirror-pairs/);

    // Whether it liquidated a portfolio is what the detail view decides: unopened, it must not pass as cash.
    const [unopened] = planRacionalMovements([
      { ...bank, incomplete: "whether it liquidated a portfolio or paid a bank account unknown — the crawl never opened its detail view" },
    ]).planned;
    expect(unopened!.blocked).toMatch(/^whether it liquidated a portfolio .* no ledger movement matches it/);
  });

  it("refuses a caja withdrawal in dollars and holds one back without a single caja", () => {
    expect(() => planRacionalMovement({ ...cajaOut, currency: "usd" })).toThrow(/only a CLP caja is mapped/);
    const second = createCaja("_2"); // two cajas: which one returned the money?
    try {
      const planned = planRacionalMovement(cajaOut);
      expect(planned.held).toMatch(/no single portafolio caja/);
      expect(planned.from_account_id).toBeNull();
    } finally {
      second.cleanup();
    }
  });
});
