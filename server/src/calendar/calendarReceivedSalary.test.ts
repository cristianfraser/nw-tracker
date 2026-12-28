import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { chileCalendarTodayYmd } from "../chileDate.js";
import { db } from "../db.js";
import { insertMovement } from "../movementWrites.js";
import { calendarRange } from "./calendarPayload.js";
import { receivedSalaryEvents } from "./calendarEvents.js";
import { APP_EVIDENCE } from "../flows/movementEvidence.js";

const TODAY = chileCalendarTodayYmd();
const MONTH = TODAY.slice(0, 7);

/** The projection's matched credits, set per test (the flows overview is mocked: no simulation here). */
const projected: { regime_id: number; movement_id: number }[] = [];

vi.mock("../flowsOverview.js", () => ({
  buildFlowsOverviewPayload: () => ({
    income_projection: {
      period_month: MONTH,
      errors: [],
      salaries: projected.map((p) => ({
        jurisdiction: "cl",
        regime_id: p.regime_id,
        regime_ids: [p.regime_id],
        employer_name: "VITEST SALARY TWICE SPA",
        display_name: "Vitest Twice",
        expected_on: TODAY,
        currency: "clp",
        days_paid: 30,
        segments: null,
        late: false,
        net_received: true,
        received: { movement_id: p.movement_id, on: TODAY, amount: { value: 700_000, currency: "clp" } },
        gross: 0,
        deductions: 0,
        net: 0,
        income: 0,
        expenses: 0,
        deposits: 0,
      })),
    },
  }),
}));

describe("calendar: a received salary shows once", () => {
  let account = 0;
  let linked = 0;
  let free = 0;
  let payslip = 0;

  beforeAll(() => {
    const group = db.prepare(`SELECT id FROM asset_groups ORDER BY id LIMIT 1`).get() as { id: number };
    account = Number(
      db
        .prepare(`INSERT INTO accounts (asset_group_id, name, exclude_from_group_totals, created_at, import_key) VALUES (?, 'vitest Twice Corriente', 0, datetime('now'), NULL)`)
        .run(group.id).lastInsertRowid
    );
    linked = insertMovement({ accountId: account, amount: 700_000, currency: "clp", occurredOn: TODAY, note: "vitest twice linked", evidence: APP_EVIDENCE });
    free = insertMovement({ accountId: account, amount: 650_000, currency: "clp", occurredOn: TODAY, note: "vitest twice free", evidence: APP_EVIDENCE });
    payslip = Number(
      db
        .prepare(
          `INSERT INTO payroll_work_earnings (period_month, employer_name, earning_type, liquido_minor, liquido_currency, source_pdf, movement_id)
           VALUES (?, 'VITEST SALARY TWICE OTHER NAME SA', 'salary', 700000, 'clp', 'vitest-salary-twice.pdf', ?)`
        )
        .run(MONTH, linked).lastInsertRowid
    );
  });

  afterAll(() => {
    db.prepare(`DELETE FROM payroll_work_earnings WHERE id = ?`).run(payslip);
    db.prepare(`DELETE FROM accounts WHERE id = ?`).run(account);
  });

  it("leaves out a projected salary whose credit a payslip already claims; keeps one whose credit is free", () => {
    projected.splice(0, projected.length, { regime_id: 901, movement_id: linked }, { regime_id: 902, movement_id: free });
    const events = receivedSalaryEvents(TODAY, calendarRange(MONTH, 1, TODAY));
    const ours = events.filter((e) => e.key === `salary|payslip|${payslip}` || e.key.startsWith("salary|90"));
    expect(ours.map((e) => e.key).sort()).toEqual([`salary|902|${MONTH}`, `salary|payslip|${payslip}`].sort());
  });
});
