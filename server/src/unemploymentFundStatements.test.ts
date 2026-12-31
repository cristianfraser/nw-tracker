import type { UnemploymentFundDocumentsPayload } from "nw-tracker-contracts";
import { describe, expect, it } from "vitest";
import { accountMarkClpAtYmd } from "./accountMarkClpAtYmd.js";
import { AFC_CIC_SERIES_KEY, type SpCesantiaRow } from "./afcCicSeries.js";
import { applyUnemploymentFundDocuments, fetchUnemploymentFundPrices, UNEMPLOYMENT_FUND_STATEMENTS_WAITING_KEY } from "./afcCertImport.js";
import { UNEMPLOYMENT_FUND_ACCOUNT_IMPORT_KEY } from "./accountIdentityKeys.js";
import { getBucketDailySeries } from "./dailySeries.js";
import { buildDashboardAccountRow } from "./dashboardAccounts.js";
import { db } from "./db.js";
import { rolledBack } from "./ingestReceiver.js";
import { minorAmountSql } from "./moneySql.js";
import { maxFirstSeenSeq, movementArrival, setFlowArrival, type FlowArrival } from "./flows/flowFirstSeen.js";
import { insertMovement } from "./movementWrites.js";
import { insertProvisionalFee } from "./unemploymentFundProvisionalFees.js";
import { statementMovements, statementsValuedThrough } from "./unemploymentFundStatements.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

/**
 * One made-up person's statements, 2021 to April 2023. The test person has no unemployment fund
 * account, so each test is a new install; it runs in a transaction that is rolled back.
 */
type Statement = UnemploymentFundDocumentsPayload["statements"][number];
type Certificate = NonNullable<UnemploymentFundDocumentsPayload["certificate"]>;

const months = (year: number, from: number, to: number): string[] => Array.from({ length: to - from + 1 }, (_, i) => `${year}-${String(from + i).padStart(2, "0")}`);

function statement(opened: string, opening: number, closed: string, payMonths: string[], gain: number, commissions: number, over: Partial<Statement> = {}): Statement {
  const contributions = payMonths.length * 10_000;
  const account_use = over.account_use ?? 0;
  return {
    period_from: opened,
    period_to: closed,
    opening: { date: opened, balance: opening },
    closing: { date: closed, balance: opening + contributions + gain - commissions - account_use },
    contributions,
    other_income: 0,
    gain,
    total_income: contributions + gain,
    commissions,
    other_outflows: 0,
    account_use,
    total_outflows: commissions + account_use,
    detail: payMonths.map((pay_month) => ({ employer: "VITEST SPA", pay_month, amount: 10_000 })),
    ...over,
  };
}

const JAN_APR = statement("2020-12-31", 50_000, "2021-04-30", months(2021, 1, 4), 3_000, 500); // → 92.500
const MAY_AUG = statement("2021-04-30", 92_500, "2021-08-31", months(2021, 5, 8), 2_000, 500); // → 134.000
const YEAR_2021 = statement("2020-12-31", 50_000, "2021-12-31", months(2021, 1, 12), 8_000, 1_500); // → 176.500
// The statements of 2022 never arrived. This one ends with a withdrawal of everything.
const JAN_APR_2023 = statement("2022-12-31", 300_000, "2023-04-30", months(2023, 1, 2), 5_000, 1_000, { account_use: 324_000 });
const ALL = [JAN_APR, MAY_AUG, YEAR_2021, JAN_APR_2023];

/** Every contribution since August 2020, paid on the 10th for the month before. */
function certificate(through: string): Certificate {
  const paid = [...months(2020, 8, 12), ...months(2021, 1, 12), ...months(2022, 1, 12), ...months(2023, 1, 2)].filter((m) => m <= through);
  const legs = paid.map((m) => ({
    period_month: m.endsWith("-01") ? `${Number(m.slice(0, 4)) - 1}-12` : `${m.slice(0, 5)}${String(Number(m.slice(5)) - 1).padStart(2, "0")}`,
    employer_rut: "11.111.111-1",
    employer: "VITEST SPA",
    taxable_income: 1_000_000,
    amount: 10_000,
    paid_on: `${m}-10`,
  }));
  return { legs, total: legs.length * 10_000 };
}

const price = (day: string, value: number): SpCesantiaRow => ({ day, cic_valor_cuota: value, cic_patrimonio: 1, fcs_valor_cuota: 1, fcs_patrimonio: 1 });
const PRICES = [price("2020-01-01", 1_000), price("2021-01-01", 1_010), price("2021-07-01", 1_030), price("2022-01-01", 1_050), price("2022-07-01", 1_080), price("2023-01-01", 1_100)];

const send = (statements: Statement[], cert: Certificate | null = null) =>
  applyUnemploymentFundDocuments({ provider: "afc", certificate: cert, statements }, cert ? PRICES : []);

type Row = { day: string; amount: number; units: number | null; kind: string | null; part: string | null };
const ledger = (accountId: number): Row[] =>
  db
    .prepare(
      `SELECT m.occurred_on AS day, ${minorAmountSql("m.amount_minor", "m.currency")} AS amount, m.units_delta AS units, m.flow_kind AS kind, p.part
         FROM movements m LEFT JOIN unemployment_fund_statement_movements p ON p.movement_id = m.id
        WHERE m.account_id = ? ORDER BY m.occurred_on, m.amount_minor, m.id`
    )
    .all(accountId) as Row[];
const statementRows = (accountId: number) => ledger(accountId).filter((r) => r.part != null && r.part !== "true_up").map((r) => [r.day, r.part, r.amount]);
const valueOn = (accountId: number, day: string): number | null => accountMarkClpAtYmd(accountId, day)?.value_clp ?? null;
const rowIds = (accountId: number) => ({
  movements: db.prepare(`SELECT id, units_delta FROM movements WHERE account_id = ? ORDER BY id`).all(accountId),
  valuations: db.prepare(`SELECT id, as_of_date, value FROM valuations WHERE account_id = ? ORDER BY id`).all(accountId),
});
const waitingMessage = () =>
  db.prepare(`SELECT body FROM app_messages WHERE condition_key = ? AND resolved_at IS NULL`).pluck().all(UNEMPLOYMENT_FUND_STATEMENTS_WAITING_KEY) as string[];

const STATED_ROWS = [
  ["2021-04-30", "contributions", 40_000],
  ["2021-04-30", "brought_forward", 50_000],
  ["2021-08-31", "contributions", 40_000],
  ["2021-12-31", "contributions", 40_000],
  ["2022-12-31", "brought_forward", 123_500],
  ["2023-04-30", "withdrawal", -324_000],
  ["2023-04-30", "contributions", 20_000],
];

describe("an unemployment fund account with mailed statements alone", () => {
  it("creates the account and values it at each printed balance until the next, nothing before the first", () => {
    rolledBack(() => {
      const d = send(ALL);
      const id = d.account_id!;
      expect(d.waiting).toBeUndefined();
      expect(waitingMessage()).toEqual([]);
      expect(db.prepare(`SELECT import_key, fund_series_key FROM accounts WHERE id = ?`).get(id)).toEqual({ import_key: UNEMPLOYMENT_FUND_ACCOUNT_IMPORT_KEY, fund_series_key: null });
      expect(valueOn(id, "2021-04-29")).toBeNull();
      const steps = ["2021-04-30", "2021-08-30", "2021-08-31", "2021-12-30", "2021-12-31", "2022-12-30", "2022-12-31", "2023-04-29", "2023-04-30", "2023-12-31"];
      expect(steps.map((day) => valueOn(id, day))).toEqual([92_500, 92_500, 134_000, 134_000, 176_500, 176_500, 300_000, 300_000, 0, 0]);
      expect(statementsValuedThrough(id)).toBe("2023-04-30");
      expect(buildDashboardAccountRow(id, "clp")).toMatchObject({ valued_from_statements_on: "2023-04-30" });
    });
  }, 30_000);

  it("counts the printed contributions and withdrawals as money moved, a balance nothing explains as brought forward, and only the rest as gain", () => {
    rolledBack(() => {
      const id = send(ALL).account_id!;
      expect(statementRows(id)).toEqual(STATED_ROWS);
      const series = getBucketDailySeries([{ account_id: id, bucket_slug: "afc" }], { unit: "clp", days: 1_000, now: new Date("2023-06-15T15:00:00Z") });
      const moved = series.points.filter((p) => p.pl != null && p.pl !== 0).map((p) => [p.as_of_date, p.pl]);
      // Gain less commission of each stretch: 2.000 − 500; 8.000 − 1.500 less what the two shorter statements printed; 5.000 − 1.000.
      expect(moved).toEqual([["2021-08-31", 1_500], ["2021-12-31", 2_500], ["2023-04-30", 4_000]]);
    });
  });

  it("gives the same result one statement at a time in any order, and a repeated send changes nothing", () => {
    rolledBack(() => {
      let id = 0;
      for (const s of [YEAR_2021, JAN_APR_2023, JAN_APR, MAY_AUG]) id = send([s]).account_id!;
      expect(statementRows(id)).toEqual(STATED_ROWS);
      expect((rowIds(id).valuations as { value: number }[]).map((v) => v.value).sort((a, b) => a - b)).toEqual([0, 92_500, 134_000, 176_500, 300_000]);
      const before = rowIds(id);
      expect(send(ALL).rows_written).toBe(0);
      expect(rowIds(id)).toEqual(before);
    });
  });

  it("a statement of a stretch already on file splits it without arriving as new, and a later one is new", () => {
    rolledBack(() => {
      const id = send([YEAR_2021]).account_id!;
      const last = maxFirstSeenSeq();
      send([JAN_APR, MAY_AUG]);
      expect(statementRows(id)).toHaveLength(4);
      expect(maxFirstSeenSeq()).toBe(last);
      // The certificate dates what the statements counted.
      send([], certificate("2021-12"));
      const inStatements = db.prepare(`SELECT id FROM movements WHERE account_id = ? AND occurred_on BETWEEN '2021-01-01' AND '2021-12-31' AND flow_kind IS NULL`).pluck().all(id) as number[];
      expect(inStatements.length).toBeGreaterThanOrEqual(12);
      expect(inStatements.every((m) => (movementArrival(m) as { stamp: { seq: number } }).stamp.seq <= last)).toBe(true);
    });
    rolledBack(() => {
      const id = send([YEAR_2021]).account_id!;
      const last = maxFirstSeenSeq();
      send([JAN_APR_2023]);
      const later = db.prepare(`SELECT s.first_seen_seq FROM movements m JOIN flow_first_seen s ON s.flow_id = m.flow_id WHERE m.account_id = ? AND m.occurred_on > '2021-12-31'`).pluck().all(id) as number[];
      expect(later.length).toBeGreaterThan(0);
      expect(later.every((seq) => seq > last)).toBe(true);
    });
  });

  it("months that arrive with ones already on file are new, by statement and by certificate", () => {
    rolledBack(() => {
      const id = send([YEAR_2021]).account_id!;
      const seqs = (from: string, to: string) =>
        db.prepare(`SELECT s.first_seen_seq FROM movements m JOIN flow_first_seen s ON s.flow_id = m.flow_id WHERE m.account_id = ? AND m.occurred_on BETWEEN ? AND ?`).pluck().all(id, from, to) as number[];
      let last = maxFirstSeenSeq();
      send([JAN_APR, MAY_AUG, JAN_APR_2023]);
      expect(seqs("2021-01-01", "2021-12-31").every((s) => s <= last)).toBe(true);
      const later = seqs("2022-01-01", "2023-12-31");
      expect([later.length > 0, later.every((s) => s > last)]).toEqual([true, true]);
      last = maxFirstSeenSeq();
      send([], certificate("2023-06"));
      send([], { ...certificate("2023-06"), legs: [...certificate("2023-06").legs, { ...certificate("2023-06").legs[0]!, period_month: "2023-05", paid_on: "2023-06-10" }], total: certificate("2023-06").total + 10_000 });
      expect(seqs("2021-01-01", "2023-04-30").every((s) => s <= last)).toBe(true);
      expect(seqs("2023-06-10", "2023-06-10").map((s) => s > last)).toEqual([true]);
    });
  });

  describe("a statement's commission or gain, written over contributions the certificate brought before it", () => {
    const stamped = (on: string): FlowArrival => ({ kind: "stamped", stamp: { on, at: `${on}T12:00:00.000Z`, seq: 1 } });
    const OLD: FlowArrival = { kind: "before_stamps" };
    /** The contributions alone, each on file since `arrival(its payment day)`. */
    const certified = (arrival: (paidOn: string) => FlowArrival, cert = certificate("2023-06")): number => {
      const id = send([], cert).account_id!;
      const rows = db.prepare(`SELECT id, flow_id, occurred_on FROM movements WHERE account_id = ?`).all(id) as { id: number; flow_id: number; occurred_on: string }[];
      for (const r of rows) setFlowArrival(r.flow_id, arrival(r.occurred_on));
      return id;
    };
    const trueUps = (id: number) => Object.fromEntries(statementMovements(id).filter((m) => m.part === "true_up").map((m) => [m.day, movementArrival(m.id)]));
    const isNew = (a: FlowArrival | undefined) => a?.kind === "stamped" && a.stamp.on >= "2026-01-01";
    const LATE = [JAN_APR, MAY_AUG, YEAR_2021];

    it("arrives as those contributions did, whichever statement comes first", () => {
      for (const order of [[LATE], LATE.map((s) => [s]), [...LATE].reverse().map((s) => [s]), [[MAY_AUG], [YEAR_2021, JAN_APR]]]) {
        for (const [arrival, wanted] of [
          [() => OLD, OLD],
          // All of the past in one read, long after it.
          [() => stamped("2024-02-01"), stamped("2024-02-01")],
        ] as const) {
          rolledBack(() => {
            const id = certified(arrival);
            for (const s of order) expect(send(s).waiting).toBeUndefined();
            expect(trueUps(id)).toEqual({ "2021-04-30": wanted, "2021-08-31": wanted, "2021-12-31": wanted });
            const last = maxFirstSeenSeq();
            expect(send(LATE).rows_written).toBe(0);
            expect(maxFirstSeenSeq()).toBe(last);
          });
        }
      }
    });

    it("is new for the newest statement of months followed as they were paid, and not once a later one is on file", () => {
      rolledBack(() => {
        const id = certified((paid) => stamped(paid));
        send([JAN_APR]);
        expect(isNew(trueUps(id)["2021-04-30"])).toBe(true);
        send([YEAR_2021]);
        expect(isNew(trueUps(id)["2021-12-31"])).toBe(true);
      });
      rolledBack(() => {
        const id = certified((paid) => stamped(paid));
        send([YEAR_2021]);
        send([JAN_APR]);
        expect(isNew(trueUps(id)["2021-12-31"])).toBe(true);
        expect(isNew(trueUps(id)["2021-04-30"])).toBe(false);
      });
    });

    it("takes the next contributions' arrival over months with none", () => {
      rolledBack(() => {
        const cert = certificate("2023-06");
        const legs = cert.legs.filter((l) => l.paid_on < "2021-05-01" || l.paid_on > "2021-09-01");
        const id = certified(() => OLD, { legs, total: legs.length * 10_000 });
        const none = statement("2021-04-30", 92_500, "2021-08-31", [], 2_000, 500);
        send([none]);
        expect(trueUps(id)).toEqual({ "2021-04-30": OLD, "2021-08-31": OLD });
      });
    });

    it("is new for the newest statement of followed months with no contribution, whether the next one was paid before it came or not", () => {
      const cert = certificate("2023-06");
      const none = statement("2021-04-30", 92_500, "2021-08-31", [], 2_000, 500);
      for (const paidSince of [false, true]) {
        rolledBack(() => {
          const legs = cert.legs.filter((l) => l.paid_on < "2021-05-01" || (paidSince && l.paid_on > "2021-09-01" && l.paid_on < "2021-10-01"));
          const id = certified((paid) => stamped(paid), { legs, total: legs.length * 10_000 });
          send([JAN_APR]);
          send([none]);
          expect([paidSince, isNew(trueUps(id)["2021-08-31"])]).toEqual([paidSince, true]);
        });
      }
    });

    it("is new with the certificate's own first read, and beside the contributions only a statement brings", () => {
      rolledBack(() => {
        const id = send(LATE, certificate("2023-06")).account_id!;
        expect(Object.values(trueUps(id)).map(isNew)).toEqual([true, true, true]);
      });
      rolledBack(() => {
        const cert = certificate("2023-06");
        const legs = cert.legs.filter((l) => l.paid_on > "2022-01-01");
        const id = certified(() => OLD, { legs, total: legs.length * 10_000 });
        send([JAN_APR]);
        expect(statementMovements(id).map((m) => isNew(movementArrival(m.id)))).not.toContain(false);
      });
    });
  });

  it("takes a corrected statement over the one it corrects, whichever comes first", () => {
    const first = { ...MAY_AUG, issued_on: "2021-09-10" };
    const corrected = { ...statement("2021-04-30", 92_500, "2021-08-31", months(2021, 5, 8), 9_000, 500), issued_on: "2021-10-02" };
    for (const order of [[first, corrected], [corrected, first]]) {
      rolledBack(() => {
        const id = send([JAN_APR]).account_id!;
        for (const s of order) expect(send([s]).waiting).toBeUndefined();
        expect(valueOn(id, "2021-08-31")).toBe(141_000);
        expect(statementRows(id).filter(([day]) => day === "2021-08-31")).toEqual([["2021-08-31", "contributions", 40_000]]);
      });
    }
  });

  it("leaves out a statement that contradicts another with nothing saying which is newer, says why, and ends the condition with it", () => {
    rolledBack(() => {
      const other = statement("2021-04-30", 92_500, "2021-08-31", months(2021, 5, 8), 9_000, 500);
      const d = send([JAN_APR, MAY_AUG, other]);
      expect(d.waiting).toEqual([{ period_to: "2021-08-31", reason: expect.stringMatching(/same period prints other figures/) }]);
      expect(valueOn(d.account_id!, "2021-08-31")).toBe(134_000);
      expect(waitingMessage()).toEqual([expect.stringMatching(/the one to 2021-08-31: .*same period/)]);
      send([JAN_APR, MAY_AUG]);
      expect(waitingMessage()).toEqual([]);
    });
  });

  it("uses a statement that prints no credited amount for its balance and its near figure, unless an exact one covers the period", () => {
    const derived = { ...statement("2020-12-31", 50_000, "2021-04-30", [], 3_000, 500), contributions: 39_980, total_income: 42_980, closing: { date: "2021-04-30", balance: 92_480 }, contributions_derived: true as const };
    rolledBack(() => {
      const id = send([derived]).account_id!;
      expect(valueOn(id, "2021-04-30")).toBe(92_480);
      expect(statementRows(id)).toEqual([["2021-04-30", "contributions", 39_980], ["2021-04-30", "brought_forward", 50_000]]);
    });
  });

  it("does not repeat a withdrawal another document already put in the ledger", () => {
    rolledBack(() => {
      const id = send([JAN_APR]).account_id!;
      insertMovement({ accountId: id, amount: -324_000, currency: "clp", occurredOn: "2023-04-12", note: "vitest retiro", evidence: APP_EVIDENCE });
      send(ALL);
      expect(statementRows(id).filter(([, part]) => part === "withdrawal")).toEqual([]);
    });
  });
});

describe("the certificate of contributions and the mailed statements", () => {
  /** The value on each day a statement prints a balance is that balance, to the peso. */
  const expectPrintedBalances = (id: number) => {
    for (const s of ALL) for (const b of [s.opening, s.closing]) expect(Math.abs(valueOn(id, b.date)! - b.balance)).toBeLessThanOrEqual(1);
  };

  it("mail, then certificate: the same account holds units, every contribution once and on its day", () => {
    rolledBack(() => {
      const stated = send(ALL).account_id!;
      const id = send(ALL, certificate("2023-02")).account_id!;
      expect(id).toBe(stated);
      expect(db.prepare(`SELECT fund_series_key FROM accounts WHERE id = ?`).pluck().get(id)).toBe(AFC_CIC_SERIES_KEY);
      expect(rowIds(id).valuations).toEqual([]);
      expect(buildDashboardAccountRow(id, "clp")).not.toHaveProperty("valued_from_statements_on");
      // Only the certificate's silence is left to the statements: the withdrawal.
      expect(statementRows(id)).toEqual([["2023-04-30", "withdrawal", -324_000]]);
      const contributions = ledger(id).filter((r) => r.kind == null && r.part == null);
      expect(contributions).toHaveLength(31);
      expect(contributions.every((r) => r.day.endsWith("-10") && r.amount === 10_000)).toBe(true);
      expectPrintedBalances(id);
      expect(valueOn(id, "2020-08-10")).toBe(10_000);
    });
  }, 30_000);

  it("certificate, then mail: the statements confirm, and the ledger is the one the other order gives", () => {
    const otherOrder = rolledBack(() => {
      send(ALL);
      return ledger(send(ALL, certificate("2023-02")).account_id!);
    });
    rolledBack(() => {
      const id = send([], certificate("2023-02")).account_id!;
      const d = send(ALL);
      expect(d.account_id).toBe(id);
      expect(d.waiting).toBeUndefined();
      expect(ledger(id)).toEqual(otherOrder);
      expectPrintedBalances(id);
      const before = rowIds(id);
      expect(send(ALL).rows_written).toBe(0);
      expect(send(ALL, certificate("2023-02")).rows_written).toBe(0);
      expect(rowIds(id)).toEqual(before);
    });
  });

  it("settles in one send when a withdrawal on file emptied the account: the true-ups before it change what it took", () => {
    rolledBack(() => {
      const id = send([], certificate("2023-02")).account_id!;
      insertMovement({ accountId: id, amount: -324_000, currency: "clp", occurredOn: "2023-04-12", note: "vitest retiro", evidence: APP_EVIDENCE });
      db.prepare(`INSERT INTO valuations (account_id, as_of_date, value) VALUES (?, '2023-04-12', 0)`).run(id);
      send([], certificate("2023-02"));
      send(ALL);
      expect(ledger(id).filter((r) => r.day === "2023-04-30")).toEqual([]);
      expect(send(ALL).rows_written).toBe(0);
      expectPrintedBalances(id);
    });
  });

  it("keeps a statement's contributions for the months an older certificate does not reach, until a newer one brings them", () => {
    rolledBack(() => {
      send(ALL);
      const id = send(ALL, certificate("2021-08")).account_id!;
      expect(statementRows(id)).toEqual([
        ["2021-12-31", "contributions", 40_000],
        ["2022-12-31", "brought_forward", expect.any(Number)],
        ["2023-04-30", "withdrawal", -324_000],
        ["2023-04-30", "contributions", 20_000],
      ]);
      expectPrintedBalances(id);
      // The money of the year with no statement came in: it is not booked as gain.
      expect(ledger(id).filter((r) => r.day === "2022-12-31" && r.kind === "savings_earnings")).toEqual([]);
      send(ALL, certificate("2023-02"));
      expect(statementRows(id)).toEqual([["2023-04-30", "withdrawal", -324_000]]);
      expectPrintedBalances(id);
    });
  });

  it("a mailed statement whose contributions the ledger holds only in part is left out and says so", () => {
    rolledBack(() => {
      const cert = certificate("2023-02");
      const legs = cert.legs.filter((l) => l.paid_on !== "2021-06-10");
      const id = send([], { legs, total: cert.total - 10_000 }).account_id!;
      // Commission booked ahead of the statement stays while the statement is out.
      const readId = Number(
        db
          .prepare(`INSERT INTO unemployment_fund_reads (provider, account_id, read_at, received_at, app_value_clp) VALUES ('afc', ?, '2021-07-15', '2021-07-15', 0)`)
          .run(id).lastInsertRowid
      );
      const read = { price_day: "2021-07-15", pesos: 1_000, unit_value: 1_030, contribution_month: null };
      insertProvisionalFee(id, readId, 0.01, read, read);
      const before = ledger(id);
      const d = send([MAY_AUG]);
      expect(d.waiting).toEqual([{ period_to: "2021-08-31", reason: expect.stringMatching(/30,000 of the 40,000 pesos/) }]);
      expect(ledger(id)).toEqual(before);
      expect(() => send([MAY_AUG], { legs, total: cert.total - 10_000 })).toThrow(/beside a certificate/);
    });
  });

  it("asks for the unit value of the years it has none of, and of none without a certificate", async () => {
    const asked: number[] = [];
    const fetchYear = async (year: number) => (asked.push(year), [price(`${year}-01-01`, 1_000)]);
    expect(await fetchUnemploymentFundPrices({ provider: "afc", certificate: null, statements: ALL }, fetchYear)).toEqual([]);
    expect(asked).toEqual([]);
    // Years far ahead of any price: a certificate is never dated there, so nothing is stored for them.
    const rows = await fetchUnemploymentFundPrices({ provider: "afc", certificate: certificate("2021-12"), statements: [] }, fetchYear);
    expect(rows).toHaveLength(asked.length);
    const stored = db.prepare(`SELECT DISTINCT substr(day, 1, 4) FROM fund_unit_daily WHERE series_key = ?`).pluck().all(AFC_CIC_SERIES_KEY) as string[];
    expect([2020, 2021].filter((y) => !stored.includes(String(y))).every((y) => asked.includes(y))).toBe(true);
  });

  it("asks for no unit value once the account holds units, even with a year missing", async () => {
    db.exec("BEGIN");
    try {
      send([], certificate("2023-02"));
      const asked: number[] = [];
      db.prepare(`DELETE FROM fund_unit_daily WHERE series_key = ? AND day LIKE '2022-%'`).run(AFC_CIC_SERIES_KEY);
      expect(await fetchUnemploymentFundPrices({ provider: "afc", certificate: certificate("2023-02"), statements: [] }, async (y) => (asked.push(y), []))).toEqual([]);
      expect(asked).toEqual([]);
    } finally {
      db.exec("ROLLBACK");
    }
  });
});
