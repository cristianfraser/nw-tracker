/**
 * `bank-balance:` on synthetic fixtures (docs/card-triage-plan.md §3): the slice of a bank account
 * whose stated balance misses a movement of the reading's own day, the transient rule it fires, and
 * the reproduction — planted with invented values, judged by the check itself, verified by its
 * signature and clean of the real slice's values.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HOME_CURRENCY } from "nw-tracker-contracts/dto/apiConstants";
import { judgeLatestBankAccountBalances } from "../../bankAccountBalances.js";
import { db } from "../../db.js";
import { insertMovement } from "../../movementWrites.js";
import { plantedLeaks } from "../investigate/leakCheck.js";
import { verdictSignature } from "../investigate/signature.js";
import { explainSlice } from "../investigate/explain.js";
import { verifyReproduction } from "../investigate/synthesize.js";
import { cutSlice, familyRules, synthesizeSlice } from "./index.js";
import { APP_EVIDENCE } from "../../flows/movementEvidence.js";

const PREFIX = "vitest triage bank balance";
let account = 0;
let key = "";

let standing = 0;

function insertSnapshot(observedAt: string, balance: number, on = account): void {
  db.prepare(
    `INSERT INTO bank_account_balance_snapshots (source_ref, issuer, number, product, currency, balance, label, status, observed_at, account_id)
     VALUES (?, 'santander', '0-000-00-00000-0', 'checking', ?, ?, ?, 'active', ?, ?)`
  ).run(`vitest-bank-balance-${on}-${observedAt}`, HOME_CURRENCY, balance, `${PREFIX} label`, observedAt, on);
  judgeLatestBankAccountBalances();
}

function insertChecking(name: string, importKey: string): number {
  const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = 'cash_eqs__cuenta_corriente'`).get() as { id: number };
  return Number(
    db
      .prepare(`INSERT INTO accounts (asset_group_id, name, exclude_from_group_totals, created_at, import_key) VALUES (?, ?, 0, datetime('now'), ?)`)
      .run(group.id, name, importKey).lastInsertRowid
  );
}

beforeAll(() => {
  account = insertChecking(`${PREFIX} checking`, "vitest:triage-bank-balance|checking");
  key = `bank-balance:${account}:${HOME_CURRENCY}`;
  const note = `${PREFIX} movement`;
  insertMovement({ accountId: account, amount: 500_000, currency: HOME_CURRENCY, occurredOn: "2024-02-01", flowKind: "deposit", note, evidence: APP_EVIDENCE });
  insertMovement({ accountId: account, amount: -12_345, currency: HOME_CURRENCY, occurredOn: "2024-03-05", note, evidence: APP_EVIDENCE });
  insertSnapshot("2024-03-06T13:00:00.000Z", 487_655);
  // Paid the day of the next login, after it: the bank's balance does not have it yet.
  insertMovement({ accountId: account, amount: -4_500, currency: HOME_CURRENCY, occurredOn: "2024-03-11", note, evidence: APP_EVIDENCE });
  insertSnapshot("2024-03-11T12:00:00.000Z", 487_655);

  // A gap that stands: from one night the bank leaves out a debit of days before, the same on every later read.
  standing = insertChecking(`${PREFIX} standing`, "vitest:triage-bank-balance|standing");
  insertMovement({ accountId: standing, amount: 800_000, currency: HOME_CURRENCY, occurredOn: "2024-02-01", flowKind: "deposit", note, evidence: APP_EVIDENCE });
  insertMovement({ accountId: standing, amount: -21_900, currency: HOME_CURRENCY, occurredOn: "2024-03-02", note, evidence: APP_EVIDENCE });
  insertSnapshot("2024-03-06T01:30:00.000Z", 778_100, standing);
  insertSnapshot("2024-03-08T01:30:00.000Z", 800_000, standing);
  insertSnapshot("2024-03-10T01:30:00.000Z", 800_000, standing);
});

/** Removes accounts (with their reads and movements): the fixtures, or only what a synthesis planted (a synthesis expects a fresh copy). */
function removeAccounts(onlyPlanted: boolean): void {
  const ids = (
    db.prepare(`SELECT id FROM accounts WHERE ${onlyPlanted ? "" : "name LIKE ? OR "}name LIKE 'triage synthetic %'`).all(...(onlyPlanted ? [] : [`${PREFIX}%`])) as { id: number }[]
  ).map((r) => r.id);
  if (ids.length === 0) return;
  const ph = ids.map(() => "?").join(", ");
  db.prepare(`DELETE FROM bank_account_balance_snapshots WHERE account_id IN (${ph})`).run(...ids);
  db.prepare(`DELETE FROM movements WHERE from_account_id IN (${ph}) OR to_account_id IN (${ph}) OR account_id IN (${ph})`).run(...ids, ...ids, ...ids);
  db.prepare(`DELETE FROM accounts WHERE id IN (${ph})`).run(...ids);
}

afterAll(() => removeAccounts(false));

describe("bank-balance triage", () => {
  it("cuts the slice from the stored checks and reads the reading's own day as the cause", () => {
    const slice = cutSlice(key, 30);
    expect(slice).toMatchObject({ diff: -4_500, within_tolerance: false });
    expect(slice.family).toBe("bank-balance:");
    expect(slice.reads.map((r) => `${r.status}/${r.streak}`)).toEqual(["ok/0", "mismatch/1"]);
    expect(slice.movements.map((m) => m.effect)).toEqual([-12_345, -4_500]);
    expect(explainSlice(slice).class).toBe("read_day");
  });

  it("finds it transient: the next login should agree", () => {
    const { rules } = familyRules(key, 30, { now: new Date(), answers: [], listed: {} });
    expect(rules?.draft).toMatchObject({ verdict: "transient", options: [], disclosure: "none", model: "rules" });
    expect(rules?.draft.expect_by).not.toBeNull();
    expect(rules?.draft.evidence.map((e) => e.ref)).toContain(`bank_account_balance_snapshots:${cutSlice(key, 30).reads.at(-1)?.id}`);
  });

  it("reproduces it with invented values: same signature, no real value planted", () => {
    const real = cutSlice(key, 30);
    const synthesis = synthesizeSlice(real, 3);
    expect(synthesis.key).not.toBe(key);
    const verified = verifyReproduction(real, synthesis, cutSlice);
    expect(verified.differs_in).toEqual([]);
    expect(verified.reproduced).toBe(true);
    const synthetic = verified.synthetic;
    if (synthetic == null || synthetic.family !== "bank-balance:") throw new Error("no planted bank slice");
    expect(verdictSignature(synthetic, explainSlice(synthetic)).explanation).toBe("read_day");
    expect(synthetic.diff).not.toBe(real.diff);
    expect(plantedLeaks(real, synthetic, () => false)).toEqual([]);
    // The check judged every planted read itself.
    expect(synthetic.reads.map((r) => r.status)).toEqual(["ok", "mismatch"]);
  });
});

describe("bank-balance reproduction of a gap that stands", () => {
  it("keeps every read's difference the newest's, and the signature tells a standing gap from a stepping one", () => {
    const real = cutSlice(`bank-balance:${standing}:${HOME_CURRENCY}`, 60);
    expect(explainSlice(real).class).toBe("ledger_movement");
    expect(verdictSignature(real, explainSlice(real)).reads).toEqual(["ok/0", "mismatch/1=", "mismatch/2="]);
    for (const seed of [1, 2, 3]) {
      removeAccounts(true);
      const verified = verifyReproduction(real, synthesizeSlice(real, seed), cutSlice);
      expect(verified.differs_in).toEqual([]);
      const synthetic = verified.synthetic;
      if (synthetic == null || synthetic.family !== "bank-balance:") throw new Error("no planted bank slice");
      const [first, second] = synthetic.reads.filter((r) => r.status === "mismatch").map((r) => r.diff);
      expect(first).toBe(second);
    }
    // A gap that grew in two steps is another signature.
    const stepped = { ...real, reads: real.reads.map((r, i) => (i === 1 ? { ...r, diff: r.diff / 2 } : r)) };
    expect(verdictSignature(stepped, explainSlice(real)).reads).toEqual(["ok/0", "mismatch/1~", "mismatch/2="]);
  });
});
