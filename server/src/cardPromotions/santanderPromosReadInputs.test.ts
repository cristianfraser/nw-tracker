import { afterEach, describe, expect, it } from "vitest";
import { db } from "../db.js";
import { santanderPromosReadInputs } from "./santanderPromosReadInputs.js";

/**
 * The promotions read's inputs (`santanderPromosReadInputs`): runs started in 2099, after every run
 * the test database holds, and a promotion of a made-up address; removed after each test.
 */
const NOW = new Date("2099-06-02T15:00:00Z");

function run(startedAt: string, steps: { label: string; ok: boolean }[], dryRun = false): void {
  db.prepare(
    `INSERT INTO ingest_runs (kind, slot_at, status, reason, started_at, finished_at, exit_code, steps_json, dry_run)
     VALUES ('hourly', ?, 'done', 'vitest-promos-read', ?, ?, 0, ?, ?)`
  ).run(startedAt, startedAt, startedAt, JSON.stringify(steps.map((s) => ({ ...s, seconds: 30 }))), dryRun ? 1 : 0);
}

afterEach(() => {
  db.prepare(`DELETE FROM ingest_runs WHERE reason = 'vitest-promos-read'`).run();
  db.prepare(`DELETE FROM card_promotions WHERE source_url = 'https://promos.vitest.test/read-inputs'`).run();
});

describe("santanderPromosReadInputs", () => {
  it("finds the newest clean and failed reads by the step's label, leaving dry runs and other steps out", () => {
    run("2099-06-01T10:30:05Z", [{ label: "Santander promotions", ok: true }]);
    run("2099-06-02T10:30:05Z", [{ label: "Santander promotions", ok: false }]);
    run("2099-06-02T11:30:05Z", [{ label: "Santander promotions (dry run)", ok: true }], true);
    run("2099-06-02T12:30:05Z", [{ label: "Santander promotions", ok: true }], true);
    run("2099-06-02T13:30:05Z", [{ label: "Transfer mails", ok: true }]);
    const inputs = santanderPromosReadInputs(NOW);
    expect(inputs.lastCleanReadAt).toEqual(new Date("2099-06-01T10:30:05Z"));
    expect(inputs.lastFailedReadAt).toEqual(new Date("2099-06-02T10:30:05Z"));
  });

  it("reads the latest last day of a stored Santander promotion", () => {
    db.prepare(
      `INSERT INTO card_promotions (issuer, source_url, title, installments, valid_from, valid_until, raw_text, first_seen_at, last_seen_at)
       VALUES ('santander', 'https://promos.vitest.test/read-inputs', '3 CUOTAS SIN INTERÉS EN TODO', 3, NULL, '2099-12-31', 'válido hasta el 31 de diciembre', ?, ?)`
    ).run(NOW.toISOString(), NOW.toISOString());
    expect(santanderPromosReadInputs(NOW).latestValidUntil).toBe("2099-12-31");
  });
});
