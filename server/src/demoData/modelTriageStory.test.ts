/**
 * The demo's recorded model answer (S3, `modelTriageStory.ts`): the fixture holds to the model's
 * schema and the rules the worker refuses an answer on, names no machine path, and replays onto a
 * synthetic account in the story's shape as a finding the findings contract accepts; a slice of
 * another shape throws.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { conditionFindingSubmitSchema } from "nw-tracker-contracts/requests/conditionFindings";
import { HOME_CURRENCY } from "nw-tracker-contracts/dto/apiConstants";
import { judgeLatestBankAccountBalances } from "../bankAccountBalances.js";
import { db } from "../db.js";
import { insertMovement } from "../movementWrites.js";
import { resolveText } from "../conditionTriage/investigate/mapBack.js";
import { cutSlice } from "../conditionTriage/families/index.js";
import type { BankBalanceStory } from "./bankBalanceStory.js";
import { loadS3Fixture, loadS3ShadowOutcome, rebindAnswer, s3FindingDraft, S3_FIXTURE_DIR, storyRoleRefs } from "./modelTriageStory.js";
import { APP_EVIDENCE } from "../flows/movementEvidence.js";

const PREFIX = "vitest demo s3";
let account = 0;
let dropped = 0;
let key = "";

function insertSnapshot(day: string, balance: number): void {
  db.prepare(
    `INSERT INTO bank_account_balance_snapshots (source_ref, issuer, number, product, currency, balance, label, status, observed_at, account_id)
     VALUES (?, 'santander', '0-000-00-00000-0', 'checking', ?, ?, ?, 'active', ?, ?)`
  ).run(`vitest-demo-s3-${day}`, HOME_CURRENCY, balance, `${PREFIX} label`, `${day}T15:00:00.000Z`, account);
  judgeLatestBankAccountBalances();
}

function story(night = "2024-02-12"): BankBalanceStory {
  return { account_id: account, night, dropped: { movement_id: dropped, occurred_on: "2024-02-01", offset: 12_345 } };
}

beforeAll(() => {
  const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = 'cash_eqs__cuenta_corriente'`).get() as { id: number };
  account = Number(
    db
      .prepare(`INSERT INTO accounts (asset_group_id, name, exclude_from_group_totals, created_at, import_key) VALUES (?, ?, 0, datetime('now'), ?)`)
      .run(group.id, `${PREFIX} checking`, "vitest:demo-s3|checking").lastInsertRowid
  );
  key = `bank-balance:${account}:${HOME_CURRENCY}`;
  const note = `${PREFIX} movement`;
  insertMovement({ accountId: account, amount: 900_000, currency: HOME_CURRENCY, occurredOn: "2024-01-20", flowKind: "deposit", note, evidence: APP_EVIDENCE });
  dropped = insertMovement({ accountId: account, amount: -12_345, currency: HOME_CURRENCY, occurredOn: "2024-02-01", note, evidence: APP_EVIDENCE });
  insertMovement({ accountId: account, amount: -50_000, currency: HOME_CURRENCY, occurredOn: "2024-02-05", note, evidence: APP_EVIDENCE });
  // The bank agrees every night, then from the story's night states the balance without the dropped debit.
  for (let d = 25; d <= 31; d++) insertSnapshot(`2024-01-${d}`, 900_000);
  for (let d = 1; d <= 11; d++) insertSnapshot(`2024-02-${String(d).padStart(2, "0")}`, d < 5 ? 887_655 : 837_655);
  insertSnapshot("2024-02-12", 850_000);
});

afterAll(() => {
  db.prepare(`DELETE FROM bank_account_balance_checks WHERE snapshot_id IN (SELECT id FROM bank_account_balance_snapshots WHERE account_id = ?)`).run(account);
  db.prepare(`DELETE FROM bank_account_balance_snapshots WHERE account_id = ?`).run(account);
  db.prepare(`DELETE FROM movements WHERE account_id = ?`).run(account);
  db.prepare(`DELETE FROM accounts WHERE id = ?`).run(account);
});

describe("the demo's recorded model answer", () => {
  it("speaks only in references, each one bound to a role the story guarantees", () => {
    const fixture = loadS3Fixture();
    const a = fixture.answer;
    const texts = [a.summary, a.missing_evidence ?? "", ...a.evidence.map((e) => e.note), ...a.options.flatMap((o) => [o.label, o.why]), ...a.questions.flatMap((q) => [q.text, ...q.choices])];
    // The worker refuses a figure outside a reference; a reference with no role would not move.
    for (const t of texts) expect(() => resolveText(t, (ref) => `<${ref}>`, "fixture")).not.toThrow();
    const used = new Set([...texts.join(" ").matchAll(/\{([^{}]*)\}/g)].map((m) => m[1]));
    for (const ref of used) expect(ref === "diff" || fixture.roles[ref ?? ""] != null, `{${ref}} has a role`).toBe(true);
    expect(a.questions.some((q) => q.blocks)).toBe(true);
  });

  it("keeps the call's shadow record, privacy-checked, with no machine path", () => {
    const outcome = loadS3ShadowOutcome();
    expect(outcome.privacy_hits).toEqual([]);
    for (const f of fs.readdirSync(path.join(S3_FIXTURE_DIR, "shadow"))) {
      const text = fs.readFileSync(path.join(S3_FIXTURE_DIR, "shadow", f), "utf8");
      expect(text, f).not.toMatch(/\/Users\/|\/home\/|\/private\/|\/var\/folders\//);
    }
  });

  it("replays onto the story's shape as a finding the findings contract accepts", () => {
    const roles = storyRoleRefs(cutSlice(key, 30), story());
    expect(roles).toMatchObject({ account: "A1", dropped: "M2", latest_movement: "M3", last_ok: "R18", night_read: "R19" }); // 19 reads planted
    expect(rebindAnswer(loadS3Fixture(), roles).summary).not.toContain("{M5}");
    const draft = s3FindingDraft(key, story());
    expect(draft).toMatchObject({ verdict: loadS3Fixture().answer.verdict, disclosure: "synthetic", reproduced: true, model: "opus" });
    expect(draft.summary).toContain("2024-02-01");
    const parsed = conditionFindingSubmitSchema.safeParse({
      ...draft,
      condition_key: key,
      episode_message_id: 1,
      basis_message_id: 1,
      job_id: 1,
      snapshot_at: new Date().toISOString(),
      answers_seen: [],
    });
    expect(parsed.success).toBe(true);
  });

  it("throws on a slice that is not the story's first morning", () => {
    expect(() => storyRoleRefs(cutSlice(key, 30), story("2024-02-11"))).toThrow(/not the story's first that differs/);
  });
});
