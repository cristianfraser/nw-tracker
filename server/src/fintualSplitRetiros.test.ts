/**
 * A retiro written from its mail that the bank then lists in parts (`fintualSplitRetiros.ts`), in both
 * arrival orders and through the imports. Each case runs in a transaction that is rolled back, on days
 * of 2097 with no other bank document.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { BankAccountMovementsPayload, BankAccountStatementsPayload } from "nw-tracker-contracts";
import { openAppMessageKeys } from "./appMessages.js";
import { applyFetchedBankAccountMovements } from "./bankAccountMovementsApply.js";
import { applyBankAccountStatements } from "./bankAccountStatementsApply.js";
import { recordBankListingRead } from "./bankDataCoverage.js";
import { applyBrokerNotifications } from "./brokerNotificationsApply.js";
import { checkingAccountId } from "./checkingCartolaImport.js";
import { db } from "./db.js";
import { declareFintualGoal } from "./fintualGoalDeclare.js";
import { settleSplitRetiros } from "./fintualSplitRetiros.js";
import { movementArrival } from "./flows/flowFirstSeen.js";
import { rolledBack } from "./ingestReceiver.js";
import { runIngestTask } from "./ingestTasks.js";
import { cuentaVistaAccountId } from "./movementBalanceCashAccounts.js";
import { insertMovement } from "./movementWrites.js";
import { fintualRetiroPaid, goalBoughtLongAgo } from "./test/brokerNotificationFixtures.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

const GOAL = "Vitest Retiro Partido";
const NUMBER = "9900990077";
const TODAY = "2099-01-05";
const PARTS = [5_000_000, 3_000_000, 1_234_567];
const TOTAL = PARTS.reduce((a, b) => a + b, 0);

let bank: number;
beforeAll(() => {
  bank = cuentaVistaAccountId();
});

// The task and the imports judge by today, which has to be after the retiros.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(`${TODAY}T15:00:00.000Z`) });
});
afterEach(() => {
  vi.useRealTimers();
});

const onLedger = (body: (goal: number) => void) =>
  rolledBack(() => {
    const goal = goalBoughtLongAgo(declareFintualGoal({ goalId: "990077001", name: GOAL, fundName: "Vitest Fund", publicSerie: 990077, apvRegime: null, categorySlug: "fintual_risky_norris", rnProxy: false }).accountId);
    db.prepare(`DELETE FROM bank_account_numbers WHERE account_id = ? AND currency = 'clp'`).run(bank);
    db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'santander', ?, 'clp')`).run(bank, NUMBER);
    body(goal);
  });

let mails = 0;
const retiro = (day = "2097-03-12", amount = TOTAL) =>
  fintualRetiroPaid({ goal: GOAL, amount_clp: amount, units: "92.3457", at: `${day}T16:00:00.000Z`, destination_account: NUMBER, message_id: `<vitest-split-${++mails}@example.com>` });
const send = (...notifications: ReturnType<typeof retiro>[]) => applyBrokerNotifications({ broker: "fintual", notifications });
const credit = (amount: number, day = "2097-03-12") => insertMovement({ accountId: bank, amount, currency: "clp", occurredOn: day, note: "vitest credit", evidence: APP_EVIDENCE });
/** The account's bank documents answer for the retiro's posting days. */
const covered = () => ["2097-03-12", "2097-03-13", "2097-03-14", "2097-03-15"].forEach((d) => recordBankListingRead(bank, d, []));
const ledger = (goal: number) =>
  db.prepare(`SELECT to_account_id, amount_minor, units_delta, occurred_on, note FROM movements WHERE from_account_id = ? ORDER BY amount_minor DESC`).all(goal);
const pesosAtBank = () =>
  (db.prepare(`SELECT COALESCE(SUM(amount_minor), 0) AS n FROM movements WHERE (account_id = @b OR to_account_id = @b) AND occurred_on LIKE '2097-%'`).get({ b: bank }) as { n: number }).n;

describe("a retiro the bank received in parts", () => {
  it("ends as the same rows whichever arrived first, and the mail sent again writes nothing", () => {
    let creditsFirst: unknown;
    onLedger((goal) => {
      PARTS.forEach((p) => credit(p));
      send(retiro());
      creditsFirst = ledger(goal);
    });
    onLedger((goal) => {
      const mail = retiro();
      expect(send(mail).written).toBe(1);
      PARTS.forEach((p) => credit(p));
      covered();
      expect(settleSplitRetiros()).toHaveLength(1);
      expect(ledger(goal)).toEqual(creditsFirst);
      expect(pesosAtBank()).toBe(TOTAL);
      expect(settleSplitRetiros()).toEqual([]);
      expect(send(mail)).toMatchObject({ written: 0, planned: [{ state: "duplicate" }] });
    });
  });

  it("keeps the mail's send time on the first credit", () => {
    onLedger(() => {
      send(retiro());
      const written = db.prepare(`SELECT movement_id AS id FROM fintual_synthetic_retiro_transfers WHERE paid_on = '2097-03-12'`).get() as { id: number };
      const time = db.prepare(`SELECT occurred_at FROM movement_event_times WHERE movement_id = ?`);
      const before = time.get(written.id);
      const arrived = movementArrival(written.id);
      expect(before).toBeDefined();
      const first = credit(PARTS[0]!);
      const others = PARTS.slice(1).map((p) => credit(p));
      covered();
      settleSplitRetiros();
      // The mail had told of every part.
      expect([first, ...others].map((id) => movementArrival(id))).toEqual(PARTS.map(() => arrived));
      expect(time.get(first)).toEqual(before);
      expect(db.prepare(`SELECT 1 FROM movements WHERE id = ?`).get(written.id)).toBeUndefined();
    });
  });

  it("is settled by the fetched listing that covers its posting days", () => {
    onLedger((goal) => {
      const checking = checkingAccountId();
      db.prepare(`DELETE FROM bank_account_numbers WHERE account_id IN (?, ?) AND currency = 'clp'`).run(checking, bank);
      db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'santander', ?, 'clp')`).run(checking, NUMBER);
      send(retiro());
      const rows = [{ date: "2097-03-08", amount: -1_000 }, ...PARTS.map((amount) => ({ date: "2097-03-12", amount }))];
      applyFetchedBankAccountMovements(
        {
          account: { issuer: "santander", product: "checking", currency: "clp" },
          movements: rows.map((r, i) => ({ ...r, currency: "clp", description: `Vitest fila ${i}`, document_no: String(i) })),
          rejected_rows: [],
        } as unknown as BankAccountMovementsPayload,
        "vitest-split-listing",
        new Date("2097-03-20T15:00:00.000Z")
      );
      expect(ledger(goal)).toMatchObject(PARTS.map((p) => ({ to_account_id: checking, amount_minor: p })));
    });
  });

  it("waits until the bank's documents cover its posting days: its one credit may still come", () => {
    onLedger(() => {
      send(retiro());
      PARTS.forEach((p) => credit(p));
      expect(settleSplitRetiros()).toEqual([]);
    });
  });

  it("two groups that add up, or one group for two retiros, are a person's: nothing moves and the check says why", () => {
    const heldBack = (why: string) => {
      covered();
      const before = pesosAtBank();
      const check = runIngestTask("synthetic_retiros_check", { dry_run: true, recheck: false });
      expect(check.report.join("\n")).toContain(why);
      expect(settleSplitRetiros()).toEqual([]);
      expect(pesosAtBank()).toBe(before);
    };
    onLedger(() => {
      send(retiro());
      [...PARTS, PARTS[0]!].forEach((p) => credit(p));
      heldBack("several groups of credits add up to it");
    });
    onLedger(() => {
      send(retiro(), { ...retiro("2097-03-11"), units: "50.1234" });
      PARTS.forEach((p) => credit(p));
      recordBankListingRead(bank, "2097-03-11", []);
      heldBack("add up to it and to another retiro");
    });
  });

  it("a group another retiro may own is a person's while that one is not due yet", () => {
    onLedger(() => {
      send(retiro("2097-03-12"), { ...retiro("2097-03-15"), units: "50.1234" });
      PARTS.forEach((p) => credit(p, "2097-03-16"));
      covered();
      expect(settleSplitRetiros()).toEqual([]);
      expect(runIngestTask("synthetic_retiros_check", { dry_run: true, recheck: false }).report.join("\n")).toContain("and to another retiro");
    });
  });

  it("a credit a person filed as income is no part of a retiro", () => {
    onLedger(() => {
      send(retiro());
      const ids = PARTS.map((p) => credit(p));
      covered();
      db.prepare(`INSERT INTO flow_income_overrides (flow_id, income_kind) SELECT flow_id, 'other' FROM movements WHERE id = ?`).run(ids[1]!);
      expect(settleSplitRetiros()).toEqual([]);
      expect(db.prepare(`SELECT account_id FROM movements WHERE id = ?`).get(ids[1]!)).toEqual({ account_id: bank });
    });
  });

  it("the check names a retiro no document lists in one condition, which ends once it is settled", () => {
    onLedger(() => {
      send(retiro());
      covered();
      const check = () => runIngestTask("synthetic_retiros_check", { dry_run: false, recheck: false });
      const open = () => openAppMessageKeys("retiro-unlisted:");
      const { id } = db.prepare(`SELECT movement_id AS id FROM fintual_synthetic_retiro_transfers WHERE paid_on = '2097-03-12'`).get() as { id: number };
      runIngestTask("synthetic_retiros_check", { dry_run: true, recheck: false });
      expect(open()).not.toContain(`retiro-unlisted:${id}`);
      expect(check()).toMatchObject({ ok: true });
      expect(check().report.join("\n")).toContain("no credit or group of credits of one day is its pesos");
      expect(open().filter((k) => k === `retiro-unlisted:${id}`)).toHaveLength(1);
      PARTS.forEach((p) => credit(p));
      check();
      expect(open()).not.toContain(`retiro-unlisted:${id}`);
    });
  });

  it("is settled by the cartola import that lists its credits, and by the check on a ledger that already holds both", () => {
    const cartola = (month: string, movements: { date: string; amount: number }[], opening: number): BankAccountStatementsPayload =>
      ({
        account: { issuer: "santander", product: "demand_deposit", currency: "clp" },
        force_reimport: false,
        unreadable: [],
        statements: [
          {
            document: `vitest-split-${month}.pdf`,
            period_month: month,
            period_from: `${month}-01`,
            period_to: month === "2097-03" ? "2097-03-31" : "2097-04-30",
            opening_balance: opening,
            closing_balance: opening + movements.reduce((a, m) => a + m.amount, 0),
            month_closing_balances: null,
            movements: movements.map((m, i) => ({ ...m, branch: "Vitest", description: `Vitest abono ${i}`, document_no: String(i + 1) })),
            skipped_rows: [],
            notes: [],
          },
        ],
      }) as unknown as BankAccountStatementsPayload;
    onLedger((goal) => {
      db.prepare(`DELETE FROM checking_cartola_imports WHERE account_id = ?`).run(bank);
      send(retiro());
      const details = applyBankAccountStatements(cartola("2097-03", PARTS.map((amount) => ({ date: "2097-03-12", amount })), 0));
      expect(details.files.map((f) => f.status), JSON.stringify(details)).toEqual(["imported"]);
      expect(details.report.join("\n")).toContain("counted once now");
      expect(ledger(goal)).toHaveLength(3);
      expect(pesosAtBank()).toBe(TOTAL);
    });
    onLedger((goal) => {
      send(retiro());
      PARTS.forEach((p) => credit(p));
      covered();
      expect(runIngestTask("synthetic_retiros_check", { dry_run: true, recheck: false }).report[0]).toContain("would become credits");
      expect(ledger(goal)).toHaveLength(1);
      expect(runIngestTask("synthetic_retiros_check", { dry_run: false, recheck: false }).ok).toBe(true);
      expect(ledger(goal)).toHaveLength(3);
      expect(pesosAtBank()).toBe(TOTAL);
    });
  });
});
