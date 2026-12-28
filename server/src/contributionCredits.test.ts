import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { insertMovement } from "./movementWrites.js";
import { recordContributionPeriods } from "./pensionContributionPeriods.js";
import { contributionCreditDueMonth } from "./contributionCredits.js";
import { checkContributionCredits } from "./ledgerIntegrity.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

const PREFIX = "vitest contribution credits";
const TODAY = "2098-06-10";

let afc = 0;
const payslips: number[] = [];

function payslip(month: string, unemployment: number): void {
  const id = Number(
    db
      .prepare(`INSERT INTO payroll_work_earnings (period_month, employer_name, liquido_minor, source_pdf) VALUES (?, ?, 900000, ?)`)
      .run(month, PREFIX, `${PREFIX}-${month}.pdf`).lastInsertRowid
  );
  payslips.push(id);
  db.prepare(`INSERT INTO payslip_lines (payslip_id, position, side, section, label, amount_minor, kind) VALUES (?, 0, 'descuento', 'legal', 'Seguro de cesantía', ?, 'unemployment')`).run(
    id,
    unemployment
  );
}

function credit(month: string, day: string): void {
  const id = insertMovement({ accountId: afc, amount: 24000, currency: "clp", occurredOn: day, unitsDelta: "3", flowKind: "deposit", evidence: APP_EVIDENCE });
  recordContributionPeriods(id, [month]);
}

beforeAll(() => {
  const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = 'retirement_afp_afc__afc'`).get() as { id: number };
  afc = Number(
    db
      .prepare(`INSERT INTO accounts (asset_group_id, name, exclude_from_group_totals, created_at, import_key) VALUES (?, ?, 0, datetime('now'), 'vitest:contribution-credits')`)
      .run(group.id, `${PREFIX} AFC`).lastInsertRowid
  );
  credit("2098-01", "2098-02-14");
  payslip("2098-01", 6000);
  payslip("2098-02", 6000);
  payslip("2098-05", 6000);
});

afterAll(() => {
  db.prepare(`DELETE FROM payslip_lines WHERE payslip_id IN (${payslips.map(() => "?").join(", ")})`).run(...payslips);
  db.prepare(`DELETE FROM payroll_work_earnings WHERE employer_name = ?`).run(PREFIX);
  db.prepare(`DELETE FROM pension_contribution_periods WHERE movement_id IN (SELECT id FROM movements WHERE account_id = ?)`).run(afc);
  db.prepare(`DELETE FROM movements WHERE account_id = ?`).run(afc);
  db.prepare(`DELETE FROM accounts WHERE id = ?`).run(afc);
});

const mine = (today: string) =>
  checkContributionCredits(today).findings.filter((f) => f.key.startsWith("contribution-credit:afc:2098-"));

describe("S10: a deducted contribution is credited at the fund", () => {
  it("finds a due month that deducted for the AFC and has no credit, and leaves a month not yet due", () => {
    expect(contributionCreditDueMonth("2098-02")).toBe("2098-05");
    expect(mine(TODAY).map((f) => f.key)).toEqual(["contribution-credit:afc:2098-02"]);
    expect(mine(TODAY)[0]?.body).toMatch(/deducted 6000 pesos/);
  });

  it("resolves once the month is credited, however late", () => {
    credit("2098-02", "2098-06-01");
    expect(mine(TODAY)).toEqual([]);
    expect(mine("2098-08-01").map((f) => f.key)).toEqual(["contribution-credit:afc:2098-05"]);
  });
});
