/**
 * `bank-cupo:` on synthetic fixtures (docs/card-triage-plan.md §3): a card whose bank cupo is one
 * open purchase lower than the app's owed, the slice cut from the stored verdicts, the question the
 * rules ask, and the reproduction on a planted card — judged by the cupo check itself, verified by
 * its signature and clean of the real slice's values.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "../../db.js";
import { judgeLatestBankCupoCapture } from "../../ccBankCupoCheck.js";
import { applyListing, listing, listingCard, listingLine } from "../../test/cardListingPayloads.js";
import { plantedLeaks } from "../investigate/leakCheck.js";
import { verdictSignature } from "../investigate/signature.js";
import { explainSlice } from "../investigate/explain.js";
import { verifyReproduction } from "../investigate/synthesize.js";
import { cutSlice, familyRules, synthesizeSlice } from "./index.js";

const LAST4 = "8823";
const PREFIX = "vitest triage bank cupo";
let account = 0;
let key = "";

function capture(observedAt: string, used: number): void {
  const id = Number(
    db
      .prepare(`INSERT INTO cc_bank_cupo_captures (source_file, observed_at, issuer) VALUES (?, ?, 'bci')`)
      .run(`card-movements-vitest-triage-${observedAt}.json`, observedAt).lastInsertRowid
  );
  db.prepare(
    `INSERT INTO cc_bank_cupo_snapshots (capture_id, account_id, currency, bank_account, plastic_last4, cupo_total, cupo_utilizado, cupo_disponible, feed_close_iso)
     VALUES (?, ?, 'clp', ?, ?, 1000000, ?, ?, NULL)`
  ).run(id, account, LAST4, LAST4, used, 1_000_000 - used);
  judgeLatestBankCupoCapture({ issuer: "bci" });
}

function cardIds(): number[] {
  return (
    db
      .prepare(
        `SELECT a.id FROM accounts a JOIN credit_card_account_config c ON c.account_id = a.id
         WHERE a.name LIKE ? OR a.name LIKE 'triage synthetic %'`
      )
      .all(`${PREFIX}%`) as { id: number }[]
  ).map((r) => r.id);
}

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-02T15:00:00Z"));
  const bucket = db.prepare(`SELECT id FROM asset_groups WHERE slug IN ('credit_card', 'credit_cards__credit_card') LIMIT 1`).get() as { id: number };
  const importKey = `credit_card_master|bci|vitest-triage-${LAST4}`;
  account = Number(
    db.prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, ?, ?, ?)`).run(bucket.id, `${PREFIX} card`, importKey, importKey).lastInsertRowid
  );
  db.prepare(
    `INSERT INTO credit_card_account_config (account_id, billing_cycle_start_day, billing_cycle_end_day, card_last4, issuer) VALUES (?, 21, 20, ?, 'bci')`
  ).run(account, LAST4);
  key = `bank-cupo:${account}:clp`;
  const shop = listingLine("2026-09-25", "VITEST TRIAGE TIENDA", 25_000);
  applyListing(listing([listingCard(LAST4, [shop], null, "bci")], undefined, "2026-09-26T12:00:00.000Z"), "card-movements-vitest-triage-1.json");
  capture("2026-09-26T12:00:00.000Z", 25_000);
  // A second purchase the app counts and the bank's cupo does not.
  const app = listingLine("2026-09-30", "VITEST TRIAGE APP", 7_990);
  applyListing(listing([listingCard(LAST4, [shop, app], null, "bci")], undefined, "2026-10-01T12:00:00.000Z"), "card-movements-vitest-triage-2.json");
  capture("2026-10-01T12:00:00.000Z", 25_000);
});

afterAll(() => {
  vi.useRealTimers();
  const ids = cardIds();
  const ph = ids.map(() => "?").join(", ");
  db.prepare(`DELETE FROM cc_bank_cupo_captures WHERE id IN (SELECT capture_id FROM cc_bank_cupo_snapshots WHERE account_id IN (${ph}))`).run(...ids);
  for (const id of ids) {
    db.prepare(`DELETE FROM cc_billing_month_metrics WHERE account_id = ?`).run(id);
    db.prepare(`DELETE FROM valuations WHERE account_id = ?`).run(id);
    db.prepare(`DELETE FROM cc_statements WHERE account_id = ?`).run(id);
    db.prepare(`DELETE FROM import_batches WHERE raw_text LIKE ?`).run(`%"account_id":${id},%`);
    db.prepare(`DELETE FROM credit_card_account_config WHERE account_id = ?`).run(id);
    db.prepare(`DELETE FROM accounts WHERE id = ?`).run(id);
  }
});

describe("bank-cupo triage", () => {
  it("cuts the slice from the stored verdicts and finds the one open line that is the difference", () => {
    const slice = cutSlice(key, 30);
    if (slice.family !== "bank-cupo:") throw new Error("not a bank-cupo slice");
    expect(slice).toMatchObject({ diff: 7_990, within_tolerance: false, issuer: "bci" });
    expect(slice.reads.map((r) => `${r.status}/${r.streak}`)).toEqual(["ok/0", "mismatch/1"]);
    expect(slice.movements.map((m) => m.effect)).toEqual([25_000, 7_990]);
    const explanation = explainSlice(slice);
    expect(explanation.class).toBe("open_line");
    expect(explanation.matching_movements.map((m) => m.note)).toEqual(["VITEST TRIAGE APP"]);
  });

  it("asks once whether the bank annulled that purchase, and writes nothing", () => {
    const { rules } = familyRules(key, 30, { now: new Date(), answers: [], fintual: null });
    expect(rules?.draft).toMatchObject({ verdict: "unknown", options: [], disclosure: "none", model: "rules" });
    expect(rules?.draft.questions).toHaveLength(1);
    const asked = rules?.draft.questions[0]?.text ?? "";
    const answered = familyRules(key, 30, { now: new Date(), answers: [{ id: 1, finding_id: null, question_id: "q1", answer: "No, it stands", question: asked }], fintual: null });
    expect(answered.rules).toBeNull();
  });

  it("reproduces it on a planted card: same signature, no real value planted", () => {
    const real = cutSlice(key, 30);
    const synthesis = synthesizeSlice(real, 5);
    expect(synthesis.key).not.toBe(key);
    const verified = verifyReproduction(real, synthesis, cutSlice);
    expect(verified.differs_in).toEqual([]);
    expect(verified.reproduced).toBe(true);
    const synthetic = verified.synthetic;
    if (synthetic == null || synthetic.family !== "bank-cupo:") throw new Error("no planted card slice");
    expect(verdictSignature(synthetic, explainSlice(synthetic)).explanation).toBe("open_line");
    expect(synthetic.diff).not.toBe(real.diff);
    expect(synthetic.reads.map((r) => r.status)).toEqual(["ok", "mismatch"]);
    expect(plantedLeaks(real, synthetic, () => false)).toEqual([]);
  });
});
