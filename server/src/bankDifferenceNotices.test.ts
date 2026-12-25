import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { HOME_CURRENCY } from "nw-tracker-contracts/dto/apiConstants";
import { markAllNotificationsRead, resolveAppMessagesByHand } from "./appMessages.js";
import { settleBankDifferences, type BankDifferenceReading } from "./bankDifferenceNotices.js";
import { db } from "./db.js";
import { runIngestTask } from "./ingestTasks.js";

const PREFIX = "vitest bank notices";
const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = 'cash_eqs__cuenta_corriente'`).get() as { id: number };
const account = Number(
  db
    .prepare(`INSERT INTO accounts (asset_group_id, name, exclude_from_group_totals, created_at, import_key) VALUES (?, ?, 0, datetime('now'), ?)`)
    .run(group.id, PREFIX, "vitest:bank-notices|checking").lastInsertRowid
);
const keyOf = (currency: string) => `bank-balance:${account}:${currency}`;

type Message = { title: string; body: string; condition_key: string | null; unread: number; open: number };

let firstId = 0;

/** This test's messages about the account: its conditions and the «difference ended» notices. */
function messages(): Message[] {
  return db
    .prepare(
      `SELECT title, body, condition_key, read_at IS NULL AS unread, resolved_at IS NULL AS open FROM app_messages
       WHERE id > ? AND kind = 'notification' AND (condition_key IN (?, ?) OR body LIKE ?) ORDER BY id`
    )
    .all(firstId, keyOf(HOME_CURRENCY), keyOf("usd"), `%${PREFIX}%`) as Message[];
}

/** The notifications that reach the owner: the ones written unread. */
const notified = () => messages().filter((m) => m.unread === 1);

/** One check run: a reading per currency given (null diff: it agrees). */
function check(day: string, diffs: Record<string, number | null>, fresh = true): void {
  const readings = Object.entries(diffs).map(
    ([currency, diff]): BankDifferenceReading => ({
      account_id: account,
      currency,
      day,
      status: diff == null ? "ok" : "mismatch",
      diff: diff ?? 0,
      fresh,
    })
  );
  const stated = Object.entries(diffs)
    .map(([currency, diff]) => `${currency} ${diff ?? "ok"}`)
    .join(", ");
  settleBankDifferences("balance", readings, () => `${PREFIX}: ${stated}`);
}

const openBody = () => messages().filter((m) => m.open === 1 && m.condition_key === keyOf(HOME_CURRENCY)).at(-1)?.body;

beforeEach(() => {
  db.prepare(`DELETE FROM bank_difference_notices WHERE account_id = ?`).run(account);
  db.prepare(`DELETE FROM app_messages WHERE condition_key IN (?, ?) OR body LIKE ?`).run(keyOf(HOME_CURRENCY), keyOf("usd"), `%${PREFIX}%`);
  firstId = (db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM app_messages`).get() as { id: number }).id;
});

afterAll(() => {
  db.prepare(`DELETE FROM app_messages WHERE condition_key IN (?, ?) OR body LIKE ?`).run(keyOf(HOME_CURRENCY), keyOf("usd"), `%${PREFIX}%`);
  db.prepare(`DELETE FROM accounts WHERE id = ?`).run(account);
});

describe("bank difference notifications", () => {
  it("says nothing while the bank's figure agrees", () => {
    check("2024-03-01", { [HOME_CURRENCY]: null });
    check("2024-03-02", { [HOME_CURRENCY]: null });
    expect(messages()).toEqual([]);
  });

  it("writes the day's later changes into the unread notification, and repeats none of them the next day", () => {
    check("2024-03-01", { [HOME_CURRENCY]: 100 });
    check("2024-03-01", { [HOME_CURRENCY]: 200 });
    check("2024-03-01", { [HOME_CURRENCY]: 300 });
    check("2024-03-02", { [HOME_CURRENCY]: 300 });
    expect(messages()).toHaveLength(1);
    expect(notified()[0]!.body).toContain("300");
  });

  it("holds a change made after the day's notification was read until the next day", () => {
    check("2024-03-01", { [HOME_CURRENCY]: 100 });
    markAllNotificationsRead();
    check("2024-03-01", { [HOME_CURRENCY]: 200 });
    check("2024-03-01", { [HOME_CURRENCY]: 300 });
    expect(notified()).toEqual([]);
    expect(openBody()).toContain("300");

    check("2024-03-02", { [HOME_CURRENCY]: 300 });
    expect(notified()).toHaveLength(1);
    expect(notified()[0]!.body).toContain("300");
  });

  it("does not repeat an unchanged difference on later days, and notifies the day it changes", () => {
    check("2024-03-01", { [HOME_CURRENCY]: 100 });
    check("2024-03-02", { [HOME_CURRENCY]: 100 });
    check("2024-03-03", { [HOME_CURRENCY]: 100 });
    expect(notified()).toHaveLength(1);
    check("2024-03-04", { [HOME_CURRENCY]: 150 });
    expect(notified()).toHaveLength(2);
  });

  it("notifies once when a difference of an earlier day ends", () => {
    check("2024-03-01", { [HOME_CURRENCY]: 100 });
    check("2024-03-02", { [HOME_CURRENCY]: null });
    check("2024-03-03", { [HOME_CURRENCY]: null });
    expect(messages().filter((m) => m.condition_key != null && m.open === 1)).toEqual([]);
    const ends = notified().filter((m) => m.condition_key == null);
    expect(ends.map((m) => m.title)).toEqual(["Bank balance difference ended"]);
  });

  it("only resolves a difference that ends the day it was notified, and notifies it anew if it comes back later", () => {
    check("2024-03-01", { [HOME_CURRENCY]: 100 });
    check("2024-03-01", { [HOME_CURRENCY]: null });
    check("2024-03-02", { [HOME_CURRENCY]: null });
    expect(messages()).toHaveLength(1);
    expect(messages()[0]!.open).toBe(0);

    check("2024-03-05", { [HOME_CURRENCY]: 100 });
    expect(notified().filter((m) => m.open === 1)).toHaveLength(1);
  });

  it("stays quiet when a difference is back the same day it was notified", () => {
    check("2024-03-01", { [HOME_CURRENCY]: 100 });
    check("2024-03-01", { [HOME_CURRENCY]: null });
    check("2024-03-01", { [HOME_CURRENCY]: 100 });
    expect(messages().filter((m) => m.open === 1).map((m) => m.unread)).toEqual([0]);
  });

  it("notifies one account once a day across its currencies, each keeping its condition", () => {
    check("2024-03-01", { [HOME_CURRENCY]: 100, usd: 2.5 });
    expect(notified()).toHaveLength(1);
    expect(new Set(messages().map((m) => m.condition_key))).toEqual(new Set([keyOf(HOME_CURRENCY), keyOf("usd")]));
  });

  it("opens a second condition of the day without a second notification, and notifies it the next day", () => {
    check("2024-03-01", { [HOME_CURRENCY]: 100, usd: null });
    markAllNotificationsRead();
    check("2024-03-01", { [HOME_CURRENCY]: 100, usd: 2.5 });
    expect(notified()).toEqual([]);
    expect(messages().filter((m) => m.condition_key === keyOf("usd") && m.open === 1)).toHaveLength(1);
    check("2024-03-02", { [HOME_CURRENCY]: 100, usd: 2.5 });
    expect(notified()).toHaveLength(1);
  });

  it("takes a difference in cents", () => {
    check("2024-03-01", { usd: 1.15 });
    check("2024-03-02", { usd: 0.07 });
    expect(notified()).toHaveLength(2);
  });

  it("leaves a condition resolved by hand closed while its difference is the same", () => {
    check("2024-03-01", { [HOME_CURRENCY]: 100 });
    resolveAppMessagesByHand(keyOf(HOME_CURRENCY));
    check("2024-03-02", { [HOME_CURRENCY]: 100 });
    check("2024-03-03", { [HOME_CURRENCY]: 100 }, false);
    expect(messages()).toHaveLength(1);
    check("2024-03-04", { [HOME_CURRENCY]: 130 });
    expect(messages().filter((m) => m.open === 1)).toHaveLength(1);
  });

  it("does not move on a mismatch judged by an earlier run", () => {
    check("2024-03-01", { [HOME_CURRENCY]: 100 }, false);
    expect(messages()).toEqual([]);
  });

  it("is what the bank check task does with a stated balance", () => {
    const stated = (observedAt: string, balance: number) => {
      db.prepare(
        `INSERT INTO bank_account_balance_snapshots (source_ref, issuer, number, product, currency, balance, label, status, observed_at, account_id)
         VALUES (?, 'santander', '0-000-00-00000-0', 'checking', ?, ?, ?, 'active', ?, ?)`
      ).run(`vitest-bank-notices-${observedAt}`, HOME_CURRENCY, balance, PREFIX, observedAt, account);
      runIngestTask("cc_bank_cupo_check", { dry_run: false, recheck: false });
    };
    try {
      stated("2024-03-01T12:00:00.000Z", 1_000);
      markAllNotificationsRead();
      stated("2024-03-01T15:00:00.000Z", 2_000);
      expect(notified()).toEqual([]);
      stated("2024-03-02T12:00:00.000Z", 2_000);
      stated("2024-03-03T12:00:00.000Z", 2_000);
      expect(notified()).toHaveLength(1);
      stated("2024-03-04T12:00:00.000Z", 0);
      expect(notified().filter((m) => m.condition_key == null)).toHaveLength(1);
    } finally {
      db.prepare(`DELETE FROM bank_account_balance_snapshots WHERE account_id = ?`).run(account);
    }
  });
});
