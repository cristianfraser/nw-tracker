import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { HOME_CURRENCY } from "nw-tracker-contracts/dto/apiConstants";
import { markAllNotificationsRead, resolveAppMessagesByHand } from "./appMessages.js";
import { settleBankDifferences, type BankDifferenceReading } from "./bankDifferenceNotices.js";
import { judgeLatestBankAccountBalances } from "./bankAccountBalances.js";
import { db } from "./db.js";
import { runIngestTask } from "./ingestTasks.js";
import { insertMovement } from "./movementWrites.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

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

/** One check run: a reading per currency given (null diff: it agrees). `at`: a UTC day and hour, `MM-DD HH`. */
function check(at: string, diffs: Record<string, number | null>, fresh = true): void {
  const observedAt = `2024-${at.replace(" ", "T")}:00:00.000Z`;
  const readings = Object.entries(diffs).map(
    ([currency, diff]): BankDifferenceReading => ({
      account_id: account,
      currency,
      observed_at: observedAt,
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

/** Two readings of one difference eight hours apart: it has lasted. Both on March 1 in Chile. */
function lasting(diffs: Record<string, number | null>): void {
  check("03-01 03", diffs);
  check("03-01 11", diffs);
}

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
    check("03-01 12", { [HOME_CURRENCY]: null });
    check("03-02 12", { [HOME_CURRENCY]: null });
    expect(messages()).toEqual([]);
  });

  it("keeps a new difference in the condition without notifying, and only resolves one that ends by itself", () => {
    check("03-01 12", { [HOME_CURRENCY]: 100 });
    check("03-01 19", { [HOME_CURRENCY]: 250 });
    expect(notified()).toEqual([]);
    expect(openBody()).toContain("250");
    check("03-01 20", { [HOME_CURRENCY]: null });
    check("03-02 20", { [HOME_CURRENCY]: null });
    expect(notified()).toEqual([]);
    expect(messages().map((m) => m.open)).toEqual([0]);
  });

  it("notifies once when the account still differs eight hours on, whatever the figure", () => {
    check("03-01 12", { [HOME_CURRENCY]: 100 });
    check("03-01 16", { [HOME_CURRENCY]: 150 });
    check("03-01 20", { [HOME_CURRENCY]: 300 });
    expect(messages()).toHaveLength(1);
    expect(notified()[0]!.body).toContain("300");
  });

  it("starts the wait again after the account agreed", () => {
    check("03-01 03", { [HOME_CURRENCY]: 100 });
    check("03-01 05", { [HOME_CURRENCY]: null });
    check("03-01 11", { [HOME_CURRENCY]: 100 });
    expect(notified()).toEqual([]);
  });

  it("orders readings by their instant, whatever offset they are stated with", () => {
    check("03-01 03", { [HOME_CURRENCY]: 100 });
    check("03-01 10", { [HOME_CURRENCY]: 100 });
    expect(notified()).toEqual([]);
    // 12:00Z, nine hours after the first, though its text sorts before the second's.
    settleBankDifferences(
      "balance",
      [{ account_id: account, currency: HOME_CURRENCY, observed_at: "2024-03-01T09:00:00-03:00", status: "mismatch", diff: 100, fresh: true }],
      () => `${PREFIX}: still`
    );
    expect(notified()).toHaveLength(1);
  });

  it("does not count a reading judged by an earlier run", () => {
    check("03-01 03", { [HOME_CURRENCY]: 100 });
    check("03-01 11", { [HOME_CURRENCY]: 100 }, false);
    expect(notified()).toEqual([]);
  });

  it("writes the day's later changes into the unread notification, and repeats none of them the next day", () => {
    lasting({ [HOME_CURRENCY]: 100 });
    check("03-01 13", { [HOME_CURRENCY]: 300 });
    check("03-02 12", { [HOME_CURRENCY]: 300 });
    expect(messages()).toHaveLength(1);
    expect(notified()[0]!.body).toContain("300");
  });

  it("holds a change made after the day's notification was read until the next day", () => {
    lasting({ [HOME_CURRENCY]: 100 });
    markAllNotificationsRead();
    check("03-01 13", { [HOME_CURRENCY]: 200 });
    check("03-01 14", { [HOME_CURRENCY]: 300 });
    expect(notified()).toEqual([]);
    expect(openBody()).toContain("300");

    check("03-02 12", { [HOME_CURRENCY]: 300 });
    expect(notified()).toHaveLength(1);
    expect(notified()[0]!.body).toContain("300");
  });

  it("does not repeat an unchanged difference on later days, and notifies the day it changes", () => {
    lasting({ [HOME_CURRENCY]: 100 });
    markAllNotificationsRead();
    check("03-02 12", { [HOME_CURRENCY]: 100 });
    check("03-03 12", { [HOME_CURRENCY]: 100 });
    expect(notified()).toEqual([]);
    check("03-04 12", { [HOME_CURRENCY]: 150 });
    expect(notified()).toHaveLength(1);
  });

  it("notifies once when a notified difference ends", () => {
    lasting({ [HOME_CURRENCY]: 100 });
    check("03-02 12", { [HOME_CURRENCY]: null });
    check("03-03 12", { [HOME_CURRENCY]: null });
    expect(messages().filter((m) => m.condition_key != null && m.open === 1)).toEqual([]);
    expect(notified().filter((m) => m.condition_key == null).map((m) => m.title)).toEqual(["Bank balance difference ended"]);
  });

  it("notifies the end of a difference notified the same day with the next day's first check", () => {
    lasting({ [HOME_CURRENCY]: 100 });
    markAllNotificationsRead();
    check("03-01 13", { [HOME_CURRENCY]: null });
    expect(notified()).toEqual([]);
    check("03-02 12", { [HOME_CURRENCY]: null });
    expect(notified().map((m) => m.condition_key)).toEqual([null]);
  });

  it("says nothing more when a notified difference is back before its end was notified", () => {
    lasting({ [HOME_CURRENCY]: 100 });
    markAllNotificationsRead();
    check("03-01 13", { [HOME_CURRENCY]: null });
    check("03-01 14", { [HOME_CURRENCY]: 100 });
    check("03-02 12", { [HOME_CURRENCY]: 100 });
    expect(notified()).toEqual([]);
    expect(messages().filter((m) => m.open === 1)).toHaveLength(1);
  });

  it("notifies one account once a day across its currencies, each keeping its condition", () => {
    lasting({ [HOME_CURRENCY]: 100, usd: 2.5 });
    expect(notified()).toHaveLength(1);
    expect(new Set(messages().map((m) => m.condition_key))).toEqual(new Set([keyOf(HOME_CURRENCY), keyOf("usd")]));
  });

  it("counts a second currency as the same account still differing, and notifies it the next day", () => {
    lasting({ [HOME_CURRENCY]: 100, usd: null });
    markAllNotificationsRead();
    check("03-01 13", { [HOME_CURRENCY]: 100, usd: 2.5 });
    expect(notified()).toEqual([]);
    check("03-02 12", { [HOME_CURRENCY]: 100, usd: 2.5 });
    expect(notified()).toHaveLength(1);
  });

  it("takes a difference in cents", () => {
    lasting({ usd: 1.15 });
    markAllNotificationsRead();
    check("03-02 12", { usd: 0.07 });
    expect(notified()).toHaveLength(1);
  });

  it("leaves a condition resolved by hand closed while its difference is the same, and its end unsaid", () => {
    lasting({ [HOME_CURRENCY]: 100 });
    resolveAppMessagesByHand(keyOf(HOME_CURRENCY));
    check("03-02 12", { [HOME_CURRENCY]: 100 });
    check("03-03 12", { [HOME_CURRENCY]: 100 }, false);
    expect(messages()).toHaveLength(1);
    check("03-04 12", { [HOME_CURRENCY]: null });
    check("03-05 12", { [HOME_CURRENCY]: null });
    expect(messages()).toHaveLength(1);
  });

  it("raises a condition resolved by hand again when its difference changes", () => {
    lasting({ [HOME_CURRENCY]: 100 });
    resolveAppMessagesByHand(keyOf(HOME_CURRENCY));
    check("03-02 12", { [HOME_CURRENCY]: 130 });
    expect(messages().filter((m) => m.open === 1)).toHaveLength(1);
  });

  it("is what the bank check task does with a stated balance", () => {
    const stated = (at: string, balance: number) => {
      db.prepare(
        `INSERT INTO bank_account_balance_snapshots (source_ref, issuer, number, product, currency, balance, label, status, observed_at, account_id)
         VALUES (?, 'santander', '0-000-00-00000-0', 'checking', ?, ?, ?, 'active', ?, ?)`
      ).run(`vitest-bank-notices-${at}`, HOME_CURRENCY, balance, PREFIX, `2024-${at.replace(" ", "T")}:00:00.000Z`, account);
      runIngestTask("cc_bank_cupo_check", { dry_run: false, recheck: false });
    };
    try {
      stated("03-01 03", 1_000);
      expect(notified()).toEqual([]);
      stated("03-01 11", 1_000);
      expect(notified()).toHaveLength(1);
      stated("03-02 12", 1_000);
      expect(notified()).toHaveLength(1);
      stated("03-03 12", 0);
      expect(notified().filter((m) => m.condition_key == null)).toHaveLength(1);
    } finally {
      db.prepare(`DELETE FROM bank_account_balance_snapshots WHERE account_id = ?`).run(account);
    }
  });

  it.each([
    ["days ago", "2024-03-01T12:00:00.000Z", "2024-02-20", "2024-03-02"],
    ["today", new Date().toISOString(), "2024-02-20", "2999-01-01"],
  ])("holds a reading of %s only to the ledger of its day: a row dated after it hides no difference", (_, observed, before, after) => {
    const verdict = () => judgeLatestBankAccountBalances().find((v) => v.account_id === account);
    const book = (amount: number, occurredOn: string) =>
      insertMovement({ accountId: account, amount, currency: HOME_CURRENCY, occurredOn, note: `${PREFIX} ${occurredOn} ${amount}`, evidence: APP_EVIDENCE });
    try {
      book(1_200, before);
      db.prepare(
        `INSERT INTO bank_account_balance_snapshots (source_ref, issuer, number, product, currency, balance, label, status, observed_at, account_id)
         VALUES ('vitest-bank-notices-asof', 'santander', '0-000-00-00000-0', 'checking', ?, 1000, ?, 'active', ?, ?)`
      ).run(HOME_CURRENCY, PREFIX, observed, account);
      expect(verdict()).toMatchObject({ status: "mismatch", diff: 200, fresh: true });
      // The ledger of all days now has the bank's pesos; the one of the reading's day does not.
      book(-200, after);
      expect(verdict()).toMatchObject({ status: "mismatch", diff: 200, fresh: false });
      book(-200, before);
      expect(verdict()).toMatchObject({ status: "ok", ledger_balance: 1_000, diff: 0, fresh: true });
    } finally {
      db.prepare(`DELETE FROM movements WHERE account_id = ?`).run(account);
      db.prepare(`DELETE FROM bank_account_balance_snapshots WHERE account_id = ?`).run(account);
    }
  });

  it("ends once the rows the ledger lacked at the verdict are booked, and never starts over an old reading", () => {
    const observed = "2024-03-01T12:00:00.000Z";
    const stated = db.prepare(
      `INSERT INTO bank_account_balance_snapshots (source_ref, issuer, number, product, currency, balance, label, status, observed_at, account_id)
       VALUES ('vitest-bank-notices-late', 'santander', '0-000-00-00000-0', 'checking', ?, 1000, ?, 'active', ?, ?)`
    );
    const run = () => runIngestTask("cc_bank_cupo_check", { dry_run: false, recheck: false });
    const verdict = () =>
      db
        .prepare(`SELECT c.status, c.diff FROM bank_account_balance_checks c JOIN bank_account_balance_snapshots s ON s.id = c.snapshot_id WHERE s.account_id = ?`)
        .all(account);
    const book = (amount: number, note: string) =>
      insertMovement({ accountId: account, amount, currency: HOME_CURRENCY, occurredOn: "2024-02-20", note: `${PREFIX} ${note}`, evidence: APP_EVIDENCE });
    const isOpen = () => messages().some((m) => m.open === 1 && m.condition_key === keyOf(HOME_CURRENCY));
    try {
      stated.run(HOME_CURRENCY, PREFIX, observed, account);
      run();
      expect(verdict()).toEqual([{ status: "mismatch", diff: -1_000 }]);
      expect(isOpen()).toBe(true);
      // Part of what was missing proves nothing yet.
      book(600, "first");
      run();
      expect(verdict()).toEqual([{ status: "mismatch", diff: -1_000 }]);
      expect(isOpen()).toBe(true);
      book(400, "second");
      run();
      expect(verdict()).toEqual([{ status: "ok", diff: 0 }]);
      expect(isOpen()).toBe(false);
      expect(notified()).toEqual([]);
      // A movement the bank had not listed at that login is no difference of that reading.
      book(50, "later");
      run();
      expect(verdict()).toEqual([{ status: "ok", diff: 0 }]);
      expect(isOpen()).toBe(false);
    } finally {
      db.prepare(`DELETE FROM movements WHERE account_id = ?`).run(account);
      db.prepare(`DELETE FROM bank_account_balance_snapshots WHERE account_id = ?`).run(account);
    }
  });
});
