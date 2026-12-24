import type { TermDepositReceiptPayload } from "nw-tracker-contracts";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { accountKindSlugForAccountId } from "./accountBucket.js";
import { accountMarkClpAtYmd } from "./accountMarkClpAtYmd.js";
import { accountBucketSlug, assertAccountsPlaced, removeAccountPlacement } from "./accountPlacement.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { checkingAccountId } from "./checkingCartolaImport.js";
import { db } from "./db.js";
import { IngestConflict, IngestRefusal } from "./ingestReceiver.js";
import { minorAmountSql } from "./moneySql.js";
import { insertMovement } from "./movementWrites.js";
import { applyTermDepositReceipt, settleTermDeposits, termDepositSchedule, termDepositValueOn } from "./termDeposits.js";

/** Synthetic deposits: no real number or amount. 2024-03-04 is a Monday; 2024-04-06 a Saturday. */
const NUMBER = "099900000001";
const opened = (p: Partial<TermDepositReceiptPayload> = {}): TermDepositReceiptPayload => ({
  bank: "santander",
  deposit_number: NUMBER,
  event: "opened",
  currency: "clp",
  principal: 1_000_000,
  payout: 1_003_000,
  start_on: "2024-03-04",
  end_on: "2024-04-03",
  renewable: false,
  ...p,
});
const collected = (p: Partial<TermDepositReceiptPayload> = {}) =>
  opened({ event: "collected", principal: 1_006_000, payout: 1_009_000, start_on: "2024-05-03", end_on: "2024-06-03", renewable: true, ...p });

let seq = 0;
const apply = (p: TermDepositReceiptPayload, today: string) => applyTermDepositReceipt(p, `<vitest-dap-${++seq}@example.test>`, today);

/** The database's own deposit account (the synthetic person has one), set aside: these tests start from none. */
const made: number[] = [];
let preexisting: { id: number; asset_group_id: number }[] = [];
const extraMovements: number[] = [];

const depositAccounts = () =>
  (db.prepare(`SELECT id, asset_group_id FROM accounts`).all() as { id: number; asset_group_id: number }[]).filter((a) => accountKindSlugForAccountId(a.id) === "dap");

beforeAll(() => {
  preexisting = depositAccounts();
});

afterEach(() => {
  for (const id of extraMovements.splice(0)) db.prepare(`DELETE FROM movements WHERE id = ?`).run(id);
  db.prepare(`DELETE FROM term_deposit_receipts WHERE deposit_number LIKE '0999%'`).run();
  for (const id of made.splice(0)) {
    removeAccountPlacement(id);
    db.prepare(`DELETE FROM accounts WHERE id = ?`).run(id);
  }
  clearAggregationCache();
});

const rows = (accountId: number) =>
  db
    .prepare(`SELECT occurred_on, ${minorAmountSql("amount_minor", "currency")} AS amount, flow_kind FROM movements WHERE account_id = ? ORDER BY occurred_on, id`)
    .all(accountId) as { occurred_on: string; amount: number; flow_kind: string | null }[];
const mark = (accountId: number, day: string) =>
  (db.prepare(`SELECT value FROM valuations WHERE account_id = ? AND as_of_date = ?`).get(accountId, day) as { value: number } | undefined)?.value;

function applied(p: TermDepositReceiptPayload, today: string): number {
  const s = apply(p, today);
  const id = s.account_id!;
  if (!made.includes(id)) made.push(id);
  return id;
}

describe("termDepositSchedule", () => {
  const o = { principal: 1_000_000, payout: 1_003_000, start_on: "2024-03-04", end_on: "2024-04-06", renewable: false };

  it("matures a deposit that does not renew on its last day, or the next bank day", () => {
    expect(termDepositSchedule(NUMBER, { opened: o }, "2024-04-07").closed).toBeNull();
    expect(termDepositSchedule(NUMBER, { opened: o }, "2024-04-08").closed).toEqual({ on: "2024-04-08", amount: 1_003_000 });
  });

  it("keeps a renewable one open at its last stated amount, and says it waits", () => {
    const s = termDepositSchedule(NUMBER, { opened: { ...o, renewable: true } }, "2024-06-01");
    expect(s).toMatchObject({ closed: null, awaiting_payout: true });
    expect(termDepositValueOn(s, "2024-06-01")).toBe(1_003_000);
  });

  it("takes the checking credit's day over the receipt's, and refuses another amount", () => {
    const c = { principal: 1_006_000, payout: 1_009_000, start_on: "2024-05-06", end_on: "2024-06-08", renewable: true };
    const facts = { opened: { ...o, renewable: true }, collected: c };
    expect(termDepositSchedule(NUMBER, { ...facts, credit: { occurred_on: "2024-06-10", amount: 1_009_000 } }, "2024-07-01").closed).toEqual({ on: "2024-06-10", amount: 1_009_000 });
    expect(() => termDepositSchedule(NUMBER, { ...facts, credit: { occurred_on: "2024-06-10", amount: 1_009_001 } }, "2024-07-01")).toThrow(IngestConflict);
  });

  it("runs straight between the amounts the receipts state", () => {
    const s = termDepositSchedule(NUMBER, { opened: { ...o, end_on: "2024-04-03" } }, "2024-03-19");
    expect(termDepositValueOn(s, "2024-03-03")).toBe(0);
    expect(termDepositValueOn(s, "2024-03-04")).toBe(1_000_000);
    expect(termDepositValueOn(s, "2024-03-19")).toBe(1_001_500);
  });
});

describe("applyTermDepositReceipt", () => {
  // The synthetic person's own deposit account would be the one used: moved off its kind for the test.
  const park = () => {
    const other = db.prepare(`SELECT id FROM asset_groups WHERE slug = 'cash_eqs__cuenta_vista'`).get() as { id: number };
    for (const a of preexisting) db.prepare(`UPDATE accounts SET asset_group_id = ? WHERE id = ?`).run(other.id, a.id);
  };
  const unpark = () => {
    for (const a of preexisting) db.prepare(`UPDATE accounts SET asset_group_id = ? WHERE id = ?`).run(a.asset_group_id, a.id);
  };
  const withoutAccount = (body: () => void) => () => {
    park();
    try {
      body();
    } finally {
      for (const id of extraMovements.splice(0)) db.prepare(`DELETE FROM movements WHERE id = ?`).run(id);
      for (const id of made.splice(0)) {
        removeAccountPlacement(id);
        db.prepare(`DELETE FROM accounts WHERE id = ?`).run(id);
      }
      unpark();
      clearAggregationCache();
    }
  };

  it("creates the account in the tree and books an open deposit, then its maturity with no further mail", withoutAccount(() => {
    expect(depositAccounts()).toEqual([]);
    const id = applied(opened(), "2024-03-19");
    expect(accountBucketSlug(id)).toBe("cash_savings");
    assertAccountsPlaced();
    expect(rows(id)).toEqual([{ occurred_on: "2024-03-04", amount: 1_000_000, flow_kind: null }]);
    expect(accountMarkClpAtYmd(id, "2024-03-19")?.value_clp).toBe(1_001_500);

    expect(settleTermDeposits("2024-04-03").rows_changed).toBe(2);
    expect(rows(id)).toEqual([
      { occurred_on: "2024-03-04", amount: 1_000_000, flow_kind: null },
      { occurred_on: "2024-04-03", amount: 3_000, flow_kind: "savings_earnings" },
      { occurred_on: "2024-04-03", amount: -1_003_000, flow_kind: null },
    ]);
    expect(mark(id, "2024-04-03")).toBe(0);
    expect(accountMarkClpAtYmd(id, "2024-05-15")?.value_clp).toBe(0);
  }));

  it("writes nothing when nothing changed", withoutAccount(() => {
    const id = applied(opened(), "2024-05-01");
    const changes = () => (db.prepare(`SELECT total_changes() AS n`).get() as { n: number }).n;
    const before = changes();
    expect(settleTermDeposits("2024-05-01").rows_changed).toBe(0);
    expect(changes()).toBe(before);
    expect(rows(id)).toHaveLength(3);
  }));

  it("derives the same ledger whichever receipt arrives first", withoutAccount(() => {
    const id = applied(collected(), "2024-07-01");
    expect(rows(id)[0]).toMatchObject({ occurred_on: "2024-05-03", amount: 1_006_000 });
    applied(opened({ renewable: true }), "2024-07-01");
    expect(rows(id)).toEqual([
      { occurred_on: "2024-03-04", amount: 1_000_000, flow_kind: null },
      { occurred_on: "2024-06-03", amount: 9_000, flow_kind: "savings_earnings" },
      { occurred_on: "2024-06-03", amount: -1_009_000, flow_kind: null },
    ].sort((a, b) => a.occurred_on.localeCompare(b.occurred_on)));
    expect(mark(id, "2024-05-03")).toBe(1_006_000);
  }));

  it("adds up the deposits open on one day", withoutAccount(() => {
    const id = applied(opened(), "2024-03-19");
    applied(opened({ deposit_number: "099900000002", principal: 500_000, payout: 501_000, start_on: "2024-03-11", end_on: "2024-04-10" }), "2024-03-19");
    expect(mark(id, "2024-03-11")).toBe(1_000_700 + 500_000);
  }));

  it("moves the payout to the day the checking account was credited", withoutAccount(() => {
    const id = applied(opened({ renewable: true }), "2024-04-20");
    expect(rows(id)).toHaveLength(1);
    extraMovements.push(
      insertMovement({ accountId: checkingAccountId(), amount: 1_003_100, currency: "clp", occurredOn: "2024-04-05", note: `import:cartola|2024-04|DAP ${NUMBER} ABONADO|doc:0000001` })
    );
    const s = settleTermDeposits("2024-04-20");
    expect(s.awaiting_payout).toEqual([]);
    expect(rows(id).at(-1)).toMatchObject({ occurred_on: "2024-04-05", amount: -1_003_100 });
  }));

  it("does not book a deposit from days the account already has other rows for, and leaves those rows", withoutAccount(() => {
    const id = applied(opened(), "2024-05-01");
    db.prepare(`DELETE FROM movements WHERE account_id = ?`).run(id);
    db.prepare(`DELETE FROM valuations WHERE account_id = ?`).run(id);
    extraMovements.push(insertMovement({ accountId: id, amount: 1_000_000, currency: "clp", occurredOn: "2024-03-04", note: "by hand" }));
    extraMovements.push(insertMovement({ accountId: id, amount: -1_000_000, currency: "clp", occurredOn: "2024-04-03", note: "by hand" }));
    expect(settleTermDeposits("2024-05-01")).toMatchObject({ rows_changed: 0, covered: [NUMBER] });
    expect(rows(id)).toHaveLength(2);
    // A later deposit is booked beside them.
    applied(opened({ deposit_number: "099900000003", start_on: "2024-04-10", end_on: "2024-05-10" }), "2024-05-01");
    expect(rows(id)).toHaveLength(3);
    expect(mark(id, "2024-04-10")).toBe(1_000_000);
  }));

  it("refuses a second receipt that states something else, and a deposit in another currency", withoutAccount(() => {
    applied(opened(), "2024-03-19");
    expect(() => apply(opened({ payout: 1_004_000 }), "2024-03-19")).toThrow(IngestConflict);
    expect(() => apply(opened({ deposit_number: "099900000004", currency: "usd" }), "2024-03-19")).toThrow(IngestRefusal);
  }));
});
