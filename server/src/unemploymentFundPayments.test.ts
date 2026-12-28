/**
 * The unemployment fund's payments in the bank (`unemploymentFundPayments.ts`), through the imports and in
 * both arrival orders: the ledger a bank document and a statement leave must not depend on which came first.
 * One made-up person in 1807, each case in a transaction that is rolled back.
 */
import type { UnemploymentFundDocumentsPayload } from "nw-tracker-contracts";
import { describe, expect, it } from "vitest";
import { accountMarkClpAtYmd } from "./accountMarkClpAtYmd.js";
import { importCuentaVistaWebPaste } from "./accountImports.js";
import { applyUnemploymentFundDocuments, settleUnemploymentFundPayments } from "./afcCertImport.js";
import type { SpCesantiaRow } from "./afcCicSeries.js";
import { afpCuotasCumulativeThroughDate } from "./afpUnoValuation.js";
import { printedCounterpart } from "./bankCounterpart.js";
import { applyFetchedBankAccountMovements } from "./bankAccountMovementsApply.js";
import { applyBankAccountStatements } from "./bankAccountStatementsApply.js";
import { recordBankListingRead } from "./bankDataCoverage.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { checkingAccountId, finishCartolaImportRun, importCartolaList } from "./checkingCartolaImport.js";
import { importCheckingPartialMovements } from "./checkingPartialMovementsImport.js";
import { getBucketDailySeries } from "./dailySeries.js";
import { db } from "./db.js";
import "./expenseAssignmentWrites.js";
import { rolledBack } from "./ingestReceiver.js";
import { runCompanyPaymentCounterparts507 } from "./migrationHooks/companyPaymentCounterparts507.js";
import { minorAmountSql } from "./moneySql.js";
import { rejectMirrorPairs } from "./movementMirrorConvert.js";
import { listMirrorPairCandidates } from "./movementMirrorPairs.js";
import { BANK_POSTED_ON_SQL } from "./movementBankPostings.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import { sumClpThroughDate } from "./movementTransfer.js";
import { insertMovement } from "./movementWrites.js";
import { READ_AFTER_ROWS } from "./test/listingFetch.js";
import { UNEMPLOYMENT_FUND_PAYMENTS_WAITING_KEY, UNEMPLOYMENT_FUND_WITHDRAWALS_DIFFER_KEY } from "./unemploymentFundPayments.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

type Statement = UnemploymentFundDocumentsPayload["statements"][number];
type Certificate = NonNullable<UnemploymentFundDocumentsPayload["certificate"]>;
type Line = { day: string; amount: number; description?: string };

const fundRut = () => (db.prepare(`SELECT rut FROM unemployment_fund_bank_identities ORDER BY rut DESC LIMIT 1`).pluck().get() as string).padStart(10, "0");
const paid = (day: string, amount: number): Line => ({ day, amount });
const textOf = (l: Line) => l.description ?? `${fundRut()} PAGO PROVEEDOR SOCIEDAD AD`;

const NUMBER = "99001807";

function bankAccount(): number {
  const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = 'cash_eqs__cuenta_corriente'`).get() as { id: number };
  const key = "import:panel|vitest-fund-payments";
  const id = Number(db.prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, 'vitest-fund-payments', ?, ?)`).run(group.id, key, key).lastInsertRowid);
  db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'santander', ?, 'clp')`).run(id, NUMBER);
  return id;
}

/** The bank account's balance after its last cartola. */
let balance = 0;
/** A case inside another: its documents start from nothing. */
const fresh = <T>(fn: () => T): T =>
  rolledBack(() => {
    balance = 900_000;
    return fn();
  });
const inRollback = (fn: (bank: number) => void) => () => {
  try {
    fresh(() => fn(bankAccount()));
  } finally {
    clearAggregationCache();
  }
};

/** One month's cartola of the bank account, then what every import of one settles. Months go in order from the first. */
function cartola(bank: number, month: string, lines: Line[], force = false): number {
  const total = lines.reduce((s, l) => s + l.amount, 0);
  const opening = force ? balance - total : balance;
  const last = String(new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).getUTCDate());
  const c = {
    source_file: `${month} vitest fund.xlsx`,
    period_month: month,
    period_from: `${month}-01`,
    period_to: `${month}-${last}`,
    saldo_inicial_clp: opening,
    saldo_final_clp: opening + total,
    movements: lines.map((l) => ({ occurred_on: l.day, amount_clp: l.amount, branch: "Principal", description: textOf(l), document_no: "" })),
    skipped: [],
    notes: [],
  };
  balance = opening + total;
  const logs: Parameters<typeof finishCartolaImportRun>[2] = [];
  importCartolaList(bank, [{ cartola: c, label: c.source_file }], { forceReimport: force }, logs);
  finishCartolaImportRun(bank, {}, logs);
  expect(logs.flatMap((l) => l.problems ?? [])).toEqual([]);
  return settleUnemploymentFundPayments();
}

function listing(bank: number, readOn: string, lines: Line[]): number {
  importCheckingPartialMovements(bank, lines.map((l) => ({ occurred_on: l.day, amount_clp: l.amount, description: textOf(l), document_no: "" })), READ_AFTER_ROWS);
  recordBankListingRead(bank, readOn, lines.map((l) => l.day));
  return settleUnemploymentFundPayments();
}

function statement(opened: string, opening: number, closed: string, payMonths: string[], gain: number, withdrawn = 0): Statement {
  const contributions = payMonths.length * 10_000;
  return {
    period_from: opened,
    period_to: closed,
    opening: { date: opened, balance: opening },
    closing: { date: closed, balance: opening + contributions + gain - withdrawn },
    contributions,
    other_income: 0,
    gain,
    total_income: contributions + gain,
    commissions: 0,
    other_outflows: 0,
    account_use: withdrawn,
    total_outflows: withdrawn,
    detail: payMonths.map((pay_month) => ({ employer: "VITEST SPA", pay_month, amount: 10_000 })),
  };
}

const JAN_APR = statement("1806-12-31", 60_000, "1807-04-30", ["1807-01", "1807-02", "1807-03", "1807-04"], 2_000); // → 102.000
/** Two payments that empty the account: the balance of April, May's contribution and 1.500 of gain. */
const MAY_AUG = statement("1807-04-30", 102_000, "1807-08-31", ["1807-05"], 1_500, 113_500); // → 0
const FIRST = () => paid("1807-05-14", 80_000);
const SECOND = () => paid("1807-06-11", 33_500);
const bankFiles = (bank: number) => {
  cartola(bank, "1807-05", [FIRST()]);
  cartola(bank, "1807-06", [SECOND()]);
};
const PRICES: SpCesantiaRow[] = [["1806-12-01", 1_000], ["1807-05-01", 1_020], ["1807-06-01", 1_025], ["1807-08-31", 1_040]].map(([day, value]) => ({ day: day as string, cic_valor_cuota: value as number, cic_patrimonio: 1, fcs_valor_cuota: 1, fcs_patrimonio: 1 }));
const CERTIFICATE: Certificate = {
  // The certificate prints every contribution: the balance of 1806 is December's.
  legs: [["1806-11", "1806-12-10", 60_000], ["1806-12", "1807-01-10", 10_000], ["1807-01", "1807-02-10", 10_000], ["1807-02", "1807-03-10", 10_000], ["1807-03", "1807-04-10", 10_000], ["1807-04", "1807-05-12", 10_000]].map(([period_month, paid_on, amount]) => ({
    period_month: period_month as string,
    employer_rut: "11.111.111-1",
    employer: "VITEST SPA",
    taxable_income: 1_000_000,
    amount: amount as number,
    paid_on: paid_on as string,
  })),
  total: 110_000,
};

const send = (statements: Statement[], certificate: Certificate | null = null) => applyUnemploymentFundDocuments({ provider: "afc", certificate, statements }, certificate ? PRICES : []).account_id!;
const valueOn = (id: number, day: string) => accountMarkClpAtYmd(id, day)?.value_clp ?? null;
const ledger = (fund: number, bank: number) =>
  db
    .prepare(
      `SELECT m.occurred_on AS day, ${BANK_POSTED_ON_SQL} AS posted, CASE WHEN m.from_account_id = @fund THEN 'to bank' WHEN m.account_id = @bank THEN 'bank' ELSE COALESCE(p.part, m.flow_kind, 'fund') END AS what,
              ${minorAmountSql("m.amount_minor", "m.currency")} AS amount, m.units_delta AS units
         FROM movements m LEFT JOIN unemployment_fund_statement_movements p ON p.movement_id = m.id
         LEFT JOIN movement_bank_postings bp ON bp.movement_id = m.id AND bp.account_id = @bank
        WHERE @fund IN (m.account_id, m.from_account_id) OR @bank IN (m.account_id, m.to_account_id) ORDER BY m.occurred_on, what, m.amount_minor`
    )
    .all({ fund, bank });
const rows = (fund: number, bank: number) => (ledger(fund, bank) as { day: string; what: string; amount: number }[]).filter((r) => r.what !== "bank" && r.what !== "opening_balance").map((r) => [r.day, r.what, r.amount]);
const open = (key: string) => db.prepare(`SELECT body FROM app_messages WHERE condition_key = ? AND resolved_at IS NULL`).pluck().all(key) as string[];
const units = (fund: number, day: string) => afpCuotasCumulativeThroughDate(fund, day);
const expectNothingOpen = () => expect([open(UNEMPLOYMENT_FUND_PAYMENTS_WAITING_KEY), open(UNEMPLOYMENT_FUND_WITHDRAWALS_DIFFER_KEY)]).toEqual([[], []]);

const APRIL = [["1807-04-30", "brought_forward", 60_000], ["1807-04-30", "contributions", 40_000]];

describe("a payment of the unemployment fund, the account valued at its statements' balances", () => {
  it("leaves the account on the bank's day, to zero and no further, and is no gain or loss", inRollback((bank) => {
    const fund = send([JAN_APR]);
    bankFiles(bank);
    const days = ["1807-05-13", "1807-05-14", "1807-06-10", "1807-06-11", "1807-12-31"];
    expect(days.map((d) => valueOn(fund, d))).toEqual([102_000, 22_000, 22_000, 0, 0]);
    // What the second payment took beyond the balance came in since April: no statement says as what yet.
    expect(rows(fund, bank)).toEqual([...APRIL, ["1807-05-14", "to bank", 80_000], ["1807-06-11", "brought_forward", 11_500], ["1807-06-11", "to bank", 33_500]]);
    const series = getBucketDailySeries([{ account_id: fund, bucket_slug: "afc" }], { unit: "clp", days: 200, now: new Date("1807-07-15T15:00:00Z") });
    expect(series.points.filter((p) => p.as_of_date > "1807-04-30" && p.pl != null && p.pl !== 0)).toEqual([]);
    expect(sumClpThroughDate(bank, "1807-06-30")).toBe(900_000 + 113_500);
    expectNothingOpen();
  }));

  it("is confirmed by the statement that prints it, and the ledger is the same whichever came first", inRollback((bank) => {
    const orders: (() => number)[] = [
      () => (send([JAN_APR]), bankFiles(bank), send([JAN_APR, MAY_AUG])),
      () => (bankFiles(bank), send([JAN_APR]), send([MAY_AUG])),
      () => {
        const fund = send([JAN_APR, MAY_AUG]);
        // Before the bank speaks the withdrawal is the statement's own row; after one payment, what is left of it.
        expect(rows(fund, bank).slice(2)).toEqual([["1807-08-31", "contributions", 10_000], ["1807-08-31", "withdrawal", -113_500]]);
        cartola(bank, "1807-05", [FIRST()]);
        expect(rows(fund, bank).filter(([, what]) => what === "withdrawal")).toEqual([["1807-08-31", "withdrawal", -33_500]]);
        expectNothingOpen();
        cartola(bank, "1807-06", [SECOND()]);
        return fund;
      },
      () => (cartola(bank, "1807-05", [FIRST()]), send([MAY_AUG, JAN_APR]), cartola(bank, "1807-06", [SECOND()]), send([])),
    ];
    const results = orders.map((run) =>
      fresh(() => {
        const fund = run();
        expect(send([JAN_APR, MAY_AUG])).toBe(fund);
        expectNothingOpen();
        expect(["1807-05-14", "1807-06-11", "1807-08-31"].map((d) => valueOn(fund, d))).toEqual([22_000, 0, 0]);
        return rows(fund, bank);
      })
    );
    for (const r of results) expect(r).toEqual(results[0]);
    expect(results[0]).toEqual([
      ...APRIL,
      ["1807-05-14", "to bank", 80_000],
      ["1807-06-11", "brought_forward", 1_500],
      ["1807-06-11", "contributions", 10_000],
      ["1807-06-11", "to bank", 33_500],
    ]);
  }), 30_000);

  it("a payment inside a stretch no statement covers is not lost in what is brought forward", inRollback((bank) => {
    const fund = send([JAN_APR, statement("1807-08-31", 50_000, "1807-12-31", ["1807-10"], 500)]);
    bankFiles(bank);
    // 102.000 and 61.500 more, less 113.500, are the 50.000 of August; 11.500 of them came in by June.
    expect(rows(fund, bank).filter(([, what]) => what === "brought_forward").slice(1)).toEqual([["1807-06-11", "brought_forward", 11_500], ["1807-08-31", "brought_forward", 50_000]]);
    expect(["1807-08-30", "1807-08-31"].map((d) => valueOn(fund, d))).toEqual([0, 50_000]);
    expectNothingOpen();
  }));

  it("a payment the bank lists days after the closing is the closed statement's, in both orders", inRollback((bank) => {
    const emptied = statement("1807-04-30", 102_000, "1807-08-31", ["1807-05"], 0, 100_000); // → 12.000
    const bankLine = () => {
      for (const m of ["05", "06", "07", "08"]) cartola(bank, `1807-${m}`, [{ day: `1807-${m}-20`, amount: -1, description: "Compra" }]);
      cartola(bank, "1807-09", [paid("1807-09-02", 100_000)]);
    };
    const orders = [() => (bankLine(), send([JAN_APR, emptied])), () => (send([JAN_APR, emptied]), bankLine(), send([]))];
    const results = orders.map((run) =>
      fresh(() => {
        const fund = run();
        cartola(bank, "1807-09", [paid("1807-09-02", 100_000)], true);
        expect(ledger(fund, bank)).toContainEqual({ day: "1807-08-31", posted: "1807-09-02", what: "to bank", amount: 100_000, units: null });
        expect(["1807-08-31", "1807-09-02"].map((d) => valueOn(fund, d))).toEqual([12_000, 12_000]);
        expectNothingOpen();
        return ledger(fund, bank);
      })
    );
    expect(results[0]).toEqual(results[1]);
  }));

  it("dated on the closing, it leaves the bank's days and its opening balance as its cartola prints them", inRollback((bank) => {
    // The first cartola on file: its opening balance is the anchor, of the day the payment moves to.
    cartola(bank, "1807-09", [paid("1807-09-02", 100_000)]);
    const anchor = () => db.prepare(`SELECT occurred_on AS day, amount_minor AS amount FROM movements WHERE account_id = ? AND note LIKE 'import:cartola|anchor|%'`).get(bank) as { day: string; amount: number };
    const before = anchor();
    const fund = send([JAN_APR, statement("1807-04-30", 102_000, "1807-08-31", ["1807-05"], 0, 100_000)]);
    expect(ledger(fund, bank)).toContainEqual({ day: "1807-08-31", posted: "1807-09-02", what: "to bank", amount: 100_000, units: null });
    expect(anchor().amount).toBe(before.amount);
    expect(anchor().day < "1807-08-31").toBe(true);
    // The guards of each import hold the ledger to the printed opening and closing, on the bank's day.
    cartola(bank, "1807-09", [paid("1807-09-02", 100_000)], true);
    cartola(bank, "1807-10", [{ day: "1807-10-20", amount: -1, description: "Compra" }]);
    expect(sumClpThroughDate(bank, "1807-10-31")).toBe(999_999);
  }));

  it("says so when the statement and the payments do not add up, and stops when they do", inRollback((bank) => {
    const less = statement("1807-04-30", 102_000, "1807-08-31", ["1807-05"], 1_500, 100_000);
    less.issued_on = "1807-09-10";
    bankFiles(bank);
    const fund = send([JAN_APR, less]);
    expect(open(UNEMPLOYMENT_FUND_WITHDRAWALS_DIFFER_KEY)).toEqual([expect.stringMatching(/1807-04-30 to 1807-08-31: the statement prints \$100000 taken out, the ledger holds \$113500/)]);
    expect(valueOn(fund, "1807-08-31")).toBe(13_500);
    send([{ ...MAY_AUG, issued_on: "1807-10-02" }]);
    expect(open(UNEMPLOYMENT_FUND_WITHDRAWALS_DIFFER_KEY)).toHaveLength(0);
  }));

  it("waits for the bank's documents before saying that a payment is missing", inRollback((bank) => {
    send([JAN_APR, MAY_AUG]);
    cartola(bank, "1807-05", [FIRST()]);
    for (const m of ["06", "07", "08"]) cartola(bank, `1807-${m}`, [{ day: `1807-${m}-20`, amount: -1, description: "Compra" }]);
    expectNothingOpen();
    cartola(bank, "1807-09", [{ day: "1807-09-20", amount: -1, description: "Compra" }]);
    expect(open(UNEMPLOYMENT_FUND_WITHDRAWALS_DIFFER_KEY)).toEqual([expect.stringMatching(/prints \$113500 taken out, the ledger holds \$80000/)]);
  }));
});

describe("which bank rows are the fund's payments", () => {
  it("reads the RUT of a company's payment, and states it for the rows on file by the migration as the importer does", inRollback((bank) => {
    expect(printedCounterpart(`${fundRut()} P.PROVEEDOR SOCIEDAD AD`)).toEqual({ rut: fundRut().replace(/^0+/, ""), name: "SOCIEDAD AD" });
    expect(printedCounterpart("0111111111 PAGO PROVEEDOR  0111111111")).toEqual({ rut: "111111111", name: null });
    expect(printedCounterpart("0111111112 PAGO PROVEEDOR SOCIEDAD AD")).toBeNull();
    cartola(bank, "1807-05", [FIRST(), { ...paid("1807-05-15", 7), description: "0111111111 P.PROVEEDOR" }, { ...paid("1807-05-15", 8), description: "0111111111 REMUNERACION X" }]);
    const all = () => db.prepare(`SELECT * FROM bank_row_counterparts WHERE movement_id IN (SELECT id FROM movements WHERE account_id = ?) ORDER BY movement_id`).all(bank);
    const written = all();
    expect(written).toHaveLength(2);
    db.prepare(`DELETE FROM bank_row_counterparts WHERE movement_id IN (SELECT id FROM movements WHERE account_id = ?)`).run(bank);
    runCompanyPaymentCounterparts507(db);
    expect(all()).toEqual(written);
  }));

  it("without an account the credit stays a credit and says so, and the statements pick it up", inRollback((bank) => {
    expect(cartola(bank, "1807-05", [FIRST()])).toBe(0);
    expect(db.prepare(`SELECT COUNT(*) FROM accounts WHERE fund_series_key = 'afc_cic' OR import_key LIKE '%afc%'`).pluck().get()).toBe(0);
    expect(open(UNEMPLOYMENT_FUND_PAYMENTS_WAITING_KEY)).toEqual([expect.stringMatching(/1807-05-14, \$80000 .*no account of the fund yet/)]);
    const fund = send([JAN_APR]);
    expect(rows(fund, bank)).toContainEqual(["1807-05-14", "to bank", 80_000]);
    expectNothingOpen();
  }));

  it("two equal payments of one day are two, and another payer's credit is nobody's", inRollback((bank) => {
    const fund = send([JAN_APR]);
    expect(cartola(bank, "1807-05", [paid("1807-05-14", 20_000), paid("1807-05-14", 20_000), { ...paid("1807-05-14", 20_000), description: "0111111111 PAGO PROVEEDOR SOCIEDAD AD" }])).toBe(2);
    expect(valueOn(fund, "1807-05-14")).toBe(62_000);
    expectNothingOpen();
  }));

  it("one that may be a withdrawal already on file is a person's", inRollback((bank) => {
    const fund = send([JAN_APR]);
    const byHand = insertMovement({ accountId: fund, amount: -80_000, currency: "clp", occurredOn: "1807-05-13", note: "vitest retiro", evidence: APP_EVIDENCE });
    expect(cartola(bank, "1807-05", [FIRST()])).toBe(0);
    expect(valueOn(fund, "1807-05-14")).toBe(22_000);
    expect(open(UNEMPLOYMENT_FUND_PAYMENTS_WAITING_KEY)).toEqual([expect.stringMatching(new RegExp(`movement ${byHand}\\): if they are one payment`))]);
    // The person says they are two payments.
    const credit = db.prepare(`SELECT id FROM movements WHERE account_id = ? AND occurred_on = '1807-05-14'`).pluck().get(bank) as number;
    expect(listMirrorPairCandidates().filter((c) => c.in.movement_id === credit).map((c) => c.out.movement_id)).toEqual([byHand]);
    rejectMirrorPairs([{ out_movement_id: byHand, in_movement_id: credit }]);
    expect(settleUnemploymentFundPayments()).toBe(1);
    expectNothingOpen();
  }));

  it("one that waits is never offered as the other leg of another account's debit", inRollback((bank) => {
    cartola(bank, "1807-05", [FIRST(), { ...paid("1807-05-14", 70_000), description: "Abono" }]);
    const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = 'cash_eqs__cuenta_corriente'`).pluck().get();
    const other = Number(db.prepare(`INSERT INTO accounts (asset_group_id, name) VALUES (?, 'vitest-fund-other')`).run(group).lastInsertRowid);
    const debits = [80_000, 70_000].map((amount) => insertMovement({ accountId: other, amount: -amount, currency: "clp", occurredOn: "1807-05-13", note: "vitest", evidence: APP_EVIDENCE }));
    expect(listMirrorPairCandidates().filter((c) => debits.includes(c.out.movement_id)).map((c) => c.out.amount)).toEqual([-70_000]);
  }));

  it("one a person marked as income stays income, and one they left out of income is still the withdrawal", inRollback((bank) => {
    for (const income of [true, false]) {
      fresh(() => {
        cartola(bank, "1807-05", [FIRST()]);
        const id = db.prepare(`SELECT id FROM movements WHERE account_id = ? AND amount_minor > 0 AND occurred_on = '1807-05-14'`).pluck().get(bank) as number;
        db.prepare(`INSERT INTO flow_income_overrides (flow_id, is_excluded, force_include) VALUES (?, ?, ?)`).run(movementFlowId(id), income ? 0 : 1, income ? 1 : 0);
        const fund = send([JAN_APR]);
        expect(valueOn(fund, "1807-05-14")).toBe(income ? 102_000 : 22_000);
      });
    }
  }));

  it("the same documents again, a forced one and the daily listing before its cartola change nothing", inRollback((bank) => {
    const fund = send([JAN_APR]);
    expect(listing(bank, "1807-05-20", [FIRST()])).toBe(1);
    const claimed = db.prepare(`SELECT id FROM movements WHERE from_account_id = ?`).pluck().all(fund);
    cartola(bank, "1807-05", [FIRST()]);
    cartola(bank, "1807-05", [FIRST()], true);
    listing(bank, "1807-05-31", [FIRST()]);
    expect(settleUnemploymentFundPayments()).toBe(0);
    expect(db.prepare(`SELECT id FROM movements WHERE from_account_id = ?`).pluck().all(fund)).toEqual(claimed);
    expect(sumClpThroughDate(bank, "1807-05-31")).toBe(980_000);
    expect(valueOn(fund, "1807-05-31")).toBe(22_000);
  }));
});

describe("every way a bank row comes in", () => {
  const account = { issuer: "santander", product: "checking", currency: "clp", number: NUMBER } as const;
  /** The fetched listing is the checking account's, whatever the case's account is. */
  const theListing = () =>
    applyFetchedBankAccountMovements(
      {
        account: { issuer: "santander", product: "checking", currency: "clp" },
        movements: [{ date: FIRST().day, description: textOf(FIRST()), amount: FIRST().amount, currency: "clp", document_no: null, wire_reference: null }],
        rejected_rows: [],
      },
      "vitest-fund-listing",
      new Date("1807-05-20T23:00:00Z")
    );
  const theStatement = () =>
    applyBankAccountStatements({
      account,
      force_reimport: false,
      unreadable: [],
      statements: [
        {
          document: "1807-05 vitest fund.xlsx",
          period_month: "1807-05",
          period_from: "1807-05-01",
          period_to: "1807-05-31",
          opening_balance: 900_000,
          closing_balance: 980_000,
          month_closing_balances: null,
          movements: [{ date: FIRST().day, description: textOf(FIRST()), amount: FIRST().amount, branch: "Principal", document_no: "" }],
          skipped_rows: [],
          notes: [],
        },
      ],
    });
  const thePaste = (bank: number) => {
    db.prepare(`UPDATE accounts SET asset_group_id = (SELECT id FROM asset_groups WHERE slug = 'cash_eqs__cuenta_vista') WHERE id = ?`).run(bank);
    importCuentaVistaWebPaste(bank, `14/05/1807; ${textOf(FIRST())}; 80.000`, new Date("1807-05-20T23:00:00Z"));
  };

  it.each([["the listing", theListing], ["the cartola", theStatement], ["the paste", thePaste]] as const)("%s claims the payment, or says that it waits; rolled back it leaves nothing", (name, apply) => {
    inRollback((bank) => {
      const claimed = (fund: number) => rows(fund, name === "the listing" ? checkingAccountId() : bank).filter(([, what]) => what === "to bank");
      fresh(() => {
        apply(bank);
        expect(open(UNEMPLOYMENT_FUND_PAYMENTS_WAITING_KEY)).toHaveLength(1);
      });
      expectNothingOpen();
      const fund = send([JAN_APR]);
      fresh(() => {
        apply(bank);
        expect(claimed(fund)).toEqual([["1807-05-14", "to bank", 80_000]]);
        expect(valueOn(fund, "1807-05-14")).toBe(22_000);
        expectNothingOpen();
      });
      expect(claimed(fund)).toEqual([]);
    })();
  });
});

describe("what a claim must not break", () => {
  it("a payment before the first statement never leaves a negative account", inRollback((bank) => {
    for (const bankFirst of [true, false]) {
      fresh(() => {
        const bankLine = () => cartola(bank, "1806-10", [paid("1806-10-14", 80_000)]);
        if (bankFirst) bankLine();
        const fund = send([JAN_APR]);
        if (!bankFirst) bankLine();
        expect(["1806-10-14", "1806-12-30"].map((d) => valueOn(fund, d) ?? 0)).toEqual([0, 0]);
        expect(valueOn(fund, "1807-04-30")).toBe(102_000);
        expect(rows(fund, bank)).toEqual([["1806-10-14", "brought_forward", 80_000], ["1806-10-14", "to bank", 80_000], ...APRIL]);
        expectNothingOpen();
      });
    }
  }));

  it("a row filed under a category waits for a person", inRollback((bank) => {
    cartola(bank, "1807-05", [FIRST()]);
    const id = db.prepare(`SELECT id FROM movements WHERE account_id = ? AND occurred_on = '1807-05-14'`).pluck().get(bank) as number;
    const category = db.prepare(`SELECT id FROM cc_expense_categories WHERE slug <> 'internal_transfer' ORDER BY id LIMIT 1`).pluck().get();
    db.prepare(`INSERT INTO flow_categories (flow_id, account_id, category_id) VALUES (?, ?, ?)`).run(movementFlowId(id), bank, category);
    const fund = send([JAN_APR]);
    expect(valueOn(fund, "1807-05-14")).toBe(102_000);
    expect(open(UNEMPLOYMENT_FUND_PAYMENTS_WAITING_KEY)).toEqual([expect.stringMatching(/a category is filed on it/)]);
  }));

  it("a payment of a day with no unit value waits for the price", inRollback((bank) => {
    const fund = send([], CERTIFICATE);
    db.prepare(`DELETE FROM fund_unit_daily WHERE series_key = 'afc_cic' AND day <= '1807-05-14'`).run();
    expect(cartola(bank, "1807-05", [FIRST()])).toBe(0);
    expect(open(UNEMPLOYMENT_FUND_PAYMENTS_WAITING_KEY)).toEqual([expect.stringMatching(/no unit value/)]);
    expect(rows(fund, bank).filter(([, what]) => what === "to bank")).toEqual([]);
  }));
});

describe("a payment of the unemployment fund, the account in units", () => {
  it("takes the units of its day, the one that empties the account exactly what is held", inRollback((bank) => {
    const fund = send([], CERTIFICATE);
    cartola(bank, "1807-05", [FIRST()]);
    const held = units(fund, "1807-05-14");
    expect(held).toBeCloseTo(60 + 40 + 10_000 / 1_020 - 80_000 / 1_020, 3);
    // The fund paid at the price of days before.
    cartola(bank, "1807-06", [paid("1807-06-11", Math.round(held * 1_028))]);
    expect(units(fund, "1807-06-11")).toBe(0);
    expectNothingOpen();
  }));

  it("the ledger is the same whichever of the bank, the statements and the certificate came first", inRollback((bank) => {
    const orders: (() => number)[] = [
      () => (bankFiles(bank), send([JAN_APR, MAY_AUG], CERTIFICATE)),
      () => (send([JAN_APR, MAY_AUG], CERTIFICATE), bankFiles(bank), send([])),
      () => (send([JAN_APR]), bankFiles(bank), send([MAY_AUG]), send([], CERTIFICATE)),
      () => (send([], CERTIFICATE), bankFiles(bank), send([JAN_APR, MAY_AUG])),
    ];
    const results = orders.map((run) =>
      fresh(() => {
        const fund = run();
        expect(units(fund, "1807-08-31")).toBe(0);
        expect(rows(fund, bank).filter(([, what]) => what === "withdrawal" || what === "to bank")).toEqual([["1807-05-14", "to bank", 80_000], ["1807-06-11", "to bank", 33_500]]);
        expectNothingOpen();
        return ledger(fund, bank);
      })
    );
    for (const r of results) expect(r).toEqual(results[0]);
  }), 30_000);
});
