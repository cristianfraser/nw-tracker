import { describe, expect, it } from "vitest";
import { bankDocumentsCover, bankDocumentsSettledThrough } from "./bankDataCoverage.js";
import { applyBankAccountMovements, applyFetchedBankAccountMovements } from "./bankAccountMovementsApply.js";
import { applyBankAccountStatements } from "./bankAccountStatementsApply.js";
import { clearAggregationCache, ensureCacheFresh } from "./cacheRegistry.js";
import { ccPaymentPairingsWithoutEvidence, listCcPaymentPairings } from "./ccPaymentMirrorEvidence.js";
import { convertCcPaymentMirrors, listCcPaymentMirrorCandidates } from "./ccPaymentMirrors.js";
import { resolveMasterAccountIdForImportCardLast4 } from "./ccConsolidatedCards.js";
import { checkingMovementBalanceClpAt, checkingTimelineMonthKeys, sumClpThroughBankPostedDate } from "./checkingCartolaBalances.js";
import { checkingAccountId } from "./checkingCartolaImport.js";
import { lastChileBankDayOfMonth } from "./checkingCartolaMonthBounds.js";
import { db } from "./db.js";
import { openBankHistoryGaps } from "./bankHistoryGaps.js";
import { createImportedAccount } from "./importedAccounts.js";
import { receiveIngest } from "./ingestHandlers.js";
import { IngestRefusal, rolledBack } from "./ingestReceiver.js";
import { chileHolidaysCoveredFromYear } from "./marketHolidays.js";
import { minorAmountSql } from "./moneySql.js";
import { bankPostedOn } from "./movementBankPostings.js";
import { insertMovement } from "./movementWrites.js";
import { applyPaymentReceipt } from "./santanderCcPaymentReceipts.js";
import { recordSyntheticRetiroTransfer } from "./fintualSyntheticRetiros.js";
import { storeBankTransferNotices } from "./bankTransferNotices.js";
import { listOverdueUnconfirmedSyntheticCcPayments } from "./santanderSyntheticCcPayments.js";
import { agreeingCartolaBalances } from "./test/cartolaFixtureBalances.js";
import { readOnChileDay } from "./test/listingFetch.js";
import { importStatementOnFile } from "./test/statementOnFile.js";
import { createTempCardMaster } from "./test/tempCardMaster.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

/**
 * When a payment is written from its receipt alone, and when one so written is overdue: only once the paying account's own bank
 * documents answer for its posting window. Paid Thursday 2026-08-06, so the deadline is Monday 08-10.
 * Every case is rolled back.
 */
const PAID_ON = "2026-08-06";
const LONG_AFTER = "2099-01-05";
const AMOUNT = 765_432;
const TAG = "VITEST COVERAGE";

const inRollback = (fn: () => void) => () => {
  try {
    rolledBack(fn);
  } finally {
    clearAggregationCache();
    // The cache sees a transaction end at the next lookup outside one: the next test opens its own at once.
    ensureCacheFresh();
  }
};

/** An account of its own, declared under a fixture number. */
function bankAccount(product: "checking" | "demand_deposit"): { id: number; number: string } {
  const number = product === "checking" ? "0079990011" : "0079990012";
  const id = createImportedAccount({
    assetGroupSlug: product === "checking" ? "cash_eqs__cuenta_corriente" : "cash_eqs__cuenta_vista",
    name: `${TAG} ${product}`,
    importKey: `vitest:coverage|${product}`,
  });
  db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'santander', ?, 'clp')`).run(id, number);
  return { id, number };
}

function pay(accountId: number, paidOn = PAID_ON): number {
  if (resolveMasterAccountIdForImportCardLast4("4321") == null) throw new Error("synthetic preset master ·4321 missing");
  const r = applyPaymentReceipt(
    { kind: "clp", paid_from_account_id: accountId, paid_on: paidOn, amount_clp: AMOUNT, amount_usd: null, card_last4: "4321" },
    `<vitest-coverage-${accountId}@test>`
  );
  if (r.status !== "synthesized" || r.movement_id == null) throw new Error(`expected a synthesized payment, got ${r.status}`);
  return r.movement_id;
}

const overdue = (movementId: number, today = LONG_AFTER) =>
  listOverdueUnconfirmedSyntheticCcPayments(today).filter((o) => o.movement_id === movementId);

/** A month's cartola of the account, its balances agreeing with the ledger; it must import. */
function importCartola(
  account: { id: number; number: string },
  product: "checking" | "demand_deposit",
  month: string,
  lastDay: string,
  movements: { date: string; amount: number }[]
): void {
  const period = { period_month: month, period_from: `${month}-01`, period_to: lastDay };
  const { opening, closing } = agreeingCartolaBalances(account.id, period, movements.map((m) => m.amount));
  const out = applyBankAccountStatements({
    account: { issuer: "santander", product, number: account.number },
    force_reimport: false,
    statements: [
      {
        document: `vitest-coverage-${product}-${month}.pdf`,
        ...period,
        opening_balance: opening,
        closing_balance: closing,
        month_closing_balances: null,
        movements: movements.map((m) => ({ ...m, branch: "Principal", description: `${TAG} PAGO TARJETA`, document_no: "" })),
        skipped_rows: [],
        notes: [],
      },
    ],
    unreadable: [],
  });
  expect(out.account_id).toBe(account.id);
  expect(out.files.map((f) => f.status), out.report.join("\n")).toEqual(["imported"]);
}

const recordCartola = (accountId: number, month: string, from: string | null, to: string | null) =>
  db.prepare(`INSERT INTO checking_cartola_imports (account_id, period_month, source_file, period_from, period_to) VALUES (?, ?, 'vitest-coverage.pdf', ?, ?)`).run(accountId, month, from, to);

/** The live account, as if only what the case sends had ever been read. */
function liveChecking(): number {
  const id = checkingAccountId();
  db.prepare(`DELETE FROM bank_listing_reads WHERE account_id = ?`).run(id);
  db.prepare(`DELETE FROM checking_cartola_imports WHERE account_id = ?`).run(id);
  return id;
}

/** The live account's recent-movements listing, read on `readOn`. */
const sendListing = (
  readOn: string,
  rows: { date: string; amount: number }[],
  rejected: string[] = [],
  apply = applyFetchedBankAccountMovements
) =>
  apply(
    {
      account: { issuer: "santander", product: "checking", currency: "clp" },
      movements: rows.map((r) => ({ ...r, description: `${TAG} ROW ${r.date}`, currency: "clp", document_no: null, wire_reference: null })),
      rejected_rows: rejected,
    },
    `vitest-coverage-${readOn}.xlsx`,
    readOnChileDay(readOn).fetchedAt
  );

describe("a synthesized card payment no bank document lists", () => {
  const listing = (readOn: string, rowDays: string[], rejected: string[] = [], apply = applyFetchedBankAccountMovements) =>
    sendListing(readOn, rowDays.map((date, i) => ({ date, amount: -(1_111 + i) })), rejected, apply);

  it("with a daily listing: overdue after two business days, naming the account", inRollback(() => {
    const id = pay(liveChecking());
    listing("2026-08-07", ["2026-08-03", "2026-08-07"]);
    expect(overdue(id)).toEqual([]); // the feed has not answered for the window yet
    listing("2026-08-10", ["2026-08-04", "2026-08-10"]);
    expect(overdue(id, "2026-08-10")).toEqual([]); // the deadline day itself is on time
    const name = (db.prepare(`SELECT name FROM accounts WHERE id = ?`).get(checkingAccountId()) as { name: string }).name;
    expect(overdue(id, "2026-08-11")).toMatchObject([{ movement_id: id, amount_clp: AMOUNT, paid_on: PAID_ON, deadline: "2026-08-10", paid_from_account: name }]);
  }));

  it("daily reads that print no old row, or none at all, still answer for the days between them", inRollback(() => {
    const id = pay(liveChecking());
    for (const day of ["2026-08-06", "2026-08-07", "2026-08-08", "2026-08-09", "2026-08-10"]) listing(day, []);
    expect(overdue(id)).toHaveLength(1);
  }));

  it("a feed that starts later, a listing with an unread row or an uploaded one says nothing about the window", inRollback(() => {
    const id = pay(liveChecking());
    listing("2026-08-12", ["2026-08-04"], ["Fila 9: monto ilegible"]);
    listing("2026-10-20", ["2026-10-01"]);
    // A file uploaded by hand: nothing says when the bank wrote it.
    listing("2026-08-12", ["2026-08-04"], [], applyBankAccountMovements);
    expect(overdue(id)).toEqual([]);
  }));

  it("from a cuenta vista: silent until its monthly statement, which confirms it", inRollback(() => {
    const vista = bankAccount("demand_deposit");
    const id = pay(vista.id);
    expect(overdue(id)).toEqual([]);
    importCartola(vista, "demand_deposit", "2026-08", "2026-08-31", [{ date: "2026-08-07", amount: -AMOUNT }]);
    expect(overdue(id)).toEqual([]);
    expect(db.prepare(`SELECT confirmed_on, confirmed_source FROM santander_synthetic_cc_payment_transfers WHERE movement_id = ?`).get(id)).toEqual({
      confirmed_on: "2026-08-07",
      confirmed_source: "cartola",
    });
  }));

  it("from a checking account with no bank feed: silent until the cartola of its month, overdue when that omits it", inRollback(() => {
    const account = bankAccount("checking");
    const id = pay(account.id);
    expect(overdue(id)).toEqual([]);
    recordCartola(account.id, "2026-08", "2026-07-31", "2026-08-31");
    expect(overdue(id)).toMatchObject([{ paid_from_account: `${TAG} checking` }]);
  }));

  it("with its month's statement missing or refused: silent, whatever other months are on file", inRollback(() => {
    const account = bankAccount("checking");
    const id = pay(account.id);
    recordCartola(account.id, "2026-07", "2026-06-30", "2026-07-31");
    recordCartola(account.id, "2026-09", "2026-08-31", "2026-09-30");
    recordCartola(account.id, "2026-10", null, null);
    expect(overdue(id)).toEqual([]);
  }));

  it("a window across two months needs both statements", inRollback(() => {
    const account = bankAccount("checking");
    const id = pay(account.id, "2026-08-31"); // deadline 2026-09-02
    recordCartola(account.id, "2026-08", "2026-07-31", "2026-08-31");
    expect(overdue(id)).toEqual([]);
    recordCartola(account.id, "2026-09", "2026-08-31", "2026-09-30");
    expect(overdue(id)).toHaveLength(1);
  }));
});

describe("bankDocumentsCover", () => {
  it("joins cartolas closing on a last bank day before the month's end with the next one's opening", inRollback(() => {
    const { id } = bankAccount("checking");
    recordCartola(id, "2026-05", "2026-04-30", "2026-05-29"); // Friday; 05-30 and 05-31 are a weekend
    expect(bankDocumentsCover(id, "2026-05-28", "2026-05-29")).toBe(true);
    expect(bankDocumentsCover(id, "2026-05-28", "2026-06-01")).toBe(false);
    recordCartola(id, "2026-06", "2026-05-29", "2026-06-30");
    expect(bankDocumentsCover(id, "2026-05-28", "2026-06-01")).toBe(true);
    expect(bankDocumentsCover(id, "2026-04-30", "2026-05-29")).toBe(false);
  }));
});

/** A receipt whose debit no bank document lists: written only past the last day those documents settle. */
describe("a receipt with no debit on file", () => {
  type Account = { id: number; number: string; product: "checking" | "demand_deposit" };
  const account = (product: Account["product"]): Account => ({ ...bankAccount(product), product });

  const receive = (a: Account, paidOn: string, last4 = "4321") => {
    const r = receiveIngest(
      "card.payment_receipt",
      { issuer: "santander", account_number: a.number, paid_on: paidOn, debt_currency: "clp", amount_clp: AMOUNT, amount_usd: null, card_last4: last4 },
      { source: { channel: "email", ref: `<vitest-wait-${a.id}-${paidOn}@test>` } }
    );
    return { ...(r.details as { status: string; movement_id: number | null }), envelope: r.status, retry: r.retry };
  };

  it("refuses a dollar receipt it cannot write for lack of the dollar amount", inRollback(() => {
    const a = account("checking");
    const send = () =>
      receiveIngest(
        "card.payment_receipt",
        { issuer: "santander", account_number: a.number, paid_on: PAID_ON, debt_currency: "usd", amount_clp: AMOUNT, amount_usd: null, card_last4: "4321" },
        { source: { channel: "email", ref: `<vitest-no-usd-${a.id}@test>` } }
      );
    expect(send).toThrow(IngestRefusal);
    expect(send).toThrow(/without a USD amount/);
  }));

  /** A month's cartola as the bank prints it; returns its import status. */
  const statement = (a: Account, month: string, from: string, to: string, opening: number, movements: [day: string, amount: number, description?: string][]): string[] => {
    const out = applyBankAccountStatements({
      account: { issuer: "santander", product: a.product, number: a.number },
      force_reimport: false,
      statements: [
        {
          document: `vitest-wait-${month}.pdf`,
          period_month: month,
          period_from: from,
          period_to: to,
          opening_balance: opening,
          closing_balance: opening + movements.reduce((s, [, amount]) => s + amount, 0),
          month_closing_balances: null,
          movements: movements.map(([date, amount, description]) => ({ date, amount, branch: "Principal", description: description ?? `${TAG} ${date}`, document_no: "" })),
          skipped_rows: [],
          notes: [],
        },
      ],
      unreadable: [],
    });
    return out.files.map((f) => (f.problems.length > 0 ? `${f.status}: ${f.problems.join("; ")}` : f.status));
  };

  const written = () =>
    ["movements", "cc_statement_lines", "cc_planted_payment_lines", "santander_synthetic_cc_payment_transfers", "ingest_documents"].map(
      (t) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n
    );
  const movement = (id: number) => db.prepare(`SELECT occurred_on, account_id FROM movements WHERE id = ?`).get(id);

  const waits = (a: Account, paidOn: string) => {
    const before = written();
    expect(receive(a, paidOn)).toMatchObject({ envelope: "applied", retry: true, status: "waiting_for_bank_document", movement_id: null });
    expect(written()).toEqual(before);
  };

  it("is written when paid after the last settled day, and when the account has no bank document at all", inRollback(() => {
    const covered = account("checking");
    expect(statement(covered, "2026-07", "2026-06-30", "2026-07-31", 1_000, [["2026-07-10", 500]])).toEqual(["imported"]);
    expect(receive(covered, "2026-08-03")).toMatchObject({ status: "synthesized", retry: false });
    // Its August cartola confirms it.
    expect(statement(covered, "2026-08", "2026-07-31", "2026-08-31", 1_500, [["2026-08-04", -AMOUNT]])).toEqual(["imported"]);

    const none = account("demand_deposit");
    expect(bankDocumentsSettledThrough(none.id)).toBeNull();
    expect(receive(none, PAID_ON)).toMatchObject({ status: "synthesized", retry: false });
  }));

  it("waits, writing nothing, only when every day it can have posted on is settled: inside a cartola's period, before a listing's read", inRollback(() => {
    const a = account("checking");
    expect(statement(a, "2026-08", "2026-07-31", "2026-08-31", 1_000, [["2026-08-10", 500]])).toEqual(["imported"]);
    waits(a, PAID_ON);
    db.prepare(`INSERT INTO bank_listing_reads (account_id, read_on, listed_from) VALUES (?, '2026-09-10', '2026-09-08')`).run(a.id);
    expect(bankDocumentsSettledThrough(a.id)).toBe("2026-09-09");
    waits(a, "2026-09-08");
    // Paid the day before the read: the bank can still post it on the read day, after the read.
    expect(receive(a, "2026-09-09")).toMatchObject({ status: "synthesized", retry: false });
  }));

  it("on a listing's read day is written at once, and the next listing confirms it instead of adding a second debit", inRollback(() => {
    const id = liveChecking();
    const earlier = { date: "2026-08-04", amount: -1_111 };
    sendListing(PAID_ON, [earlier]);
    expect(bankDocumentsSettledThrough(id)).toBe("2026-08-05");
    // The overdue check does count the read day.
    expect(bankDocumentsCover(id, PAID_ON, PAID_ON)).toBe(true);

    const receipt = (paidOn: string) =>
      applyPaymentReceipt(
        { kind: "clp", paid_from_account_id: id, paid_on: paidOn, amount_clp: AMOUNT, amount_usd: null, card_last4: "4321" },
        `<vitest-read-day-${paidOn}@test>`
      );
    expect(receipt("2026-08-04")).toMatchObject({ status: "waiting_for_bank_document", movement_id: null });
    const movementId = pay(id);

    sendListing("2026-08-07", [earlier, { date: "2026-08-07", amount: -AMOUNT }]);
    expect(db.prepare(`SELECT confirmed_on FROM santander_synthetic_cc_payment_transfers WHERE movement_id = ?`).get(movementId)).toEqual({
      confirmed_on: "2026-08-07",
    });
    expect(
      db
        .prepare(
          `SELECT id FROM movements WHERE (account_id = ? OR from_account_id = ?) AND ABS(${minorAmountSql("amount_minor", "currency")}) = ?`
        )
        .all(id, id, AMOUNT)
    ).toEqual([{ id: movementId }]);
  }));

  it("is written inside a history gap, counted in its net; the missing cartola confirms it and every later one still agrees", inRollback(() => {
    const a = account("demand_deposit");
    expect(statement(a, "2026-07", "2026-06-30", "2026-07-31", 1_000, [["2026-07-10", 500]])).toEqual(["imported"]);
    // August is missing: what came in went out to the card, so the gap's net is zero.
    expect(statement(a, "2026-09", "2026-08-31", "2026-09-30", 1_500, [["2026-09-10", 200]])).toEqual(["imported"]);
    expect(openBankHistoryGaps(a.id)).toMatchObject([{ first_missing_month: "2026-08", net: 0, unexplained: 0 }]);
    const written = receive(a, PAID_ON);
    expect(written).toMatchObject({ status: "synthesized", retry: false });
    // The bank's balances around the gap already hold the payment: the entry is what else moved.
    expect(openBankHistoryGaps(a.id)).toMatchObject([{ net: 0, unexplained: AMOUNT }]);
    expect(statement(a, "2026-10", "2026-09-30", "2026-10-30", 1_700, [["2026-10-05", 100]])).toEqual(["imported"]);
    expect(statement(a, "2026-08", "2026-07-31", "2026-08-31", 1_500, [["2026-08-04", AMOUNT], ["2026-08-07", -AMOUNT]])).toEqual(["imported"]);

    expect(openBankHistoryGaps(a.id)).toEqual([]);
    expect(bankPostedOn(written.movement_id!, a.id)).toBe("2026-08-07");
    expect(receive(a, PAID_ON)).toMatchObject({ envelope: "duplicate" });
    expect(statement(a, "2026-11", "2026-10-30", "2026-11-30", 1_800, [["2026-11-05", 100]])).toEqual(["imported"]);
  }));

  it("paid on the closing day of a cartola already on file: written at once, since the next one can still list it", inRollback(() => {
    const a = account("checking");
    // Friday 07-31 closes July; the bank posts the payment on Monday 08-03.
    expect(statement(a, "2026-07", "2026-06-30", "2026-07-31", 1_000_000, [["2026-07-10", 500]])).toEqual(["imported"]);
    // The day before, every day it could post on is in July's cartola, which lacks it.
    waits(a, "2026-07-30");
    const settled = receive(a, "2026-07-31");
    expect(settled).toMatchObject({ status: "synthesized", retry: false });
    expect(statement(a, "2026-08", "2026-07-31", "2026-08-31", 1_000_500, [["2026-08-03", -AMOUNT]])).toEqual(["imported"]);
    expect(movement(settled.movement_id!)).toMatchObject({ occurred_on: "2026-07-31" });
    expect(bankPostedOn(settled.movement_id!, a.id)).toBe("2026-08-03");
    expect(statement(a, "2026-09", "2026-08-31", "2026-09-30", 1_000_500 - AMOUNT, [["2026-09-10", 200]])).toEqual(["imported"]);
  }));

  /** The account's pesos at the end of `day`: as shown, and as the bank's documents date them. */
  const balances = (a: Account, days: string[]) =>
    days.map((day) => [day, checkingMovementBalanceClpAt(a.id, day), sumClpThroughBankPostedDate(a.id, day)]);
  /** The payment's rows on the account: its day, the bank's day, and whether the bank confirmed a synthesized one. */
  const paymentRows = (a: Account) =>
    (
      db
        .prepare(
          `SELECT m.id, m.occurred_on FROM movements m
           WHERE (m.account_id = ? OR m.from_account_id = ?) AND ABS(${minorAmountSql("m.amount_minor", "m.currency")}) = ?`
        )
        .all(a.id, a.id, AMOUNT) as { id: number; occurred_on: string }[]
    ).map((r) => ({ occurred_on: r.occurred_on, bank_day: bankPostedOn(r.id, a.id) }));
  const CLOSING_DAYS = ["2026-07-30", "2026-07-31", "2026-08-03", "2026-08-31", "2026-09-30"];

  // 2019 is before the stored holiday calendar: Good Friday 04-19 reads as a working day there.
  it("paid before a holiday of a year with no calendar, receipt first: the cartola's row confirms it and adds none", inRollback(() => {
    const a = account("checking");
    expect(receive(a, "2019-04-18")).toMatchObject({ status: "synthesized" });
    expect(statement(a, "2019-04", "2019-03-29", "2019-04-30", 0, [["2019-04-02", 1_000_000], ["2019-04-22", -AMOUNT]])).toEqual(["imported"]);
    expect(paymentRows(a)).toEqual([{ occurred_on: "2019-04-18", bank_day: "2019-04-22" }]);
    expect(checkingMovementBalanceClpAt(a.id, "2019-04-30")).toBe(1_000_000 - AMOUNT);
  }));

  it("paid before a holiday of a year with no calendar, cartola first: the receipt re-dates its row", inRollback(() => {
    const a = account("checking");
    expect(statement(a, "2019-04", "2019-03-29", "2019-04-30", 0, [["2019-04-02", 1_000_000], ["2019-04-22", -AMOUNT]])).toEqual(["imported"]);
    expect(receive(a, "2019-04-18")).toMatchObject({ status: "redated" });
    expect(paymentRows(a)).toEqual([{ occurred_on: "2019-04-18", bank_day: "2019-04-22" }]);
    expect(checkingMovementBalanceClpAt(a.id, "2019-04-30")).toBe(1_000_000 - AMOUNT);
  }));

  // 31 December is closed for banks only: a payment made after the cut-off on the 30th, or on the
  // 31st, posts on January's first bank day.
  const YEAR_END: [paidOn: string, posted: string][] = [
    ["2025-12-30", "2026-01-02"], // Tuesday; Wednesday the 31st, Thursday 1 January
    ["2026-12-30", "2027-01-04"], // Wednesday; Thursday the 31st, Friday the 1st, the weekend
    ["2027-12-30", "2028-01-03"], // Thursday; Friday the 31st, the weekend
    ["2028-12-30", "2029-01-02"], // Saturday; Sunday the 31st, Monday the 1st
    ["2029-12-30", "2030-01-02"], // Sunday; Monday the 31st, Tuesday the 1st
    ["2026-12-31", "2027-01-04"],
    ["2029-12-31", "2030-01-02"],
  ];
  const january = (a: Account, paidOn: string, posted: string) =>
    statement(a, posted.slice(0, 7), lastChileBankDayOfMonth(paidOn.slice(0, 7)), `${posted.slice(0, 7)}-31`, 0, [[posted, 1_000_000], [posted, -AMOUNT]]);
  const onePayment = (a: Account, paidOn: string, posted: string) => {
    expect(paymentRows(a)).toEqual([{ occurred_on: paidOn, bank_day: posted }]);
    expect(checkingMovementBalanceClpAt(a.id, `${posted.slice(0, 7)}-31`)).toBe(1_000_000 - AMOUNT);
    expect(sumClpThroughBankPostedDate(a.id, `${posted.slice(0, 7)}-31`)).toBe(1_000_000 - AMOUNT);
  };

  it.each(YEAR_END)("paid %s, posted %s, receipt first: January's cartola confirms it and adds none", (paidOn, posted) =>
    inRollback(() => {
      const a = account("checking");
      expect(receive(a, paidOn)).toMatchObject({ status: "synthesized" });
      expect(january(a, paidOn, posted)).toEqual(["imported"]);
      onePayment(a, paidOn, posted);
    })()
  );

  it.each(YEAR_END)("paid %s, posted %s, cartola first: the receipt re-dates its row", (paidOn, posted) =>
    inRollback(() => {
      const a = account("checking");
      expect(january(a, paidOn, posted)).toEqual(["imported"]);
      expect(receive(a, paidOn)).toMatchObject({ status: "redated" });
      onePayment(a, paidOn, posted);
    })()
  );

  it.each(YEAR_END)("paid %s, posted %s, the daily listing first: the receipt re-dates its row", (paidOn, posted) =>
    inRollback(() => {
      const id = liveChecking();
      sendListing(posted, [{ date: posted, amount: -AMOUNT }]);
      const paid = applyPaymentReceipt({ kind: "clp", paid_from_account_id: id, paid_on: paidOn, amount_clp: AMOUNT, amount_usd: null, card_last4: "4321" }, `<vitest-year-end-${paidOn}@test>`);
      expect(paid.status).toBe("redated");
      expect(db.prepare(`SELECT occurred_on FROM movements WHERE id = ?`).get(paid.movement_id)).toEqual({ occurred_on: paidOn });
      expect(bankPostedOn(paid.movement_id!, id)).toBe(posted);
    })()
  );

  it("paid on a cartola's closing day, written before that cartola comes: both cartolas import and the next one confirms it", inRollback(() => {
    const a = account("checking");
    expect(statement(a, "2026-06", "2026-05-29", "2026-06-30", 1_000_000, [["2026-06-10", 500]])).toEqual(["imported"]);
    // Friday 07-31 closes July; the bank posts the payment on Monday 08-03, in August's cartola.
    const paid = receive(a, "2026-07-31");
    expect(paid).toMatchObject({ status: "synthesized", retry: false });
    // Shown from the payment day on; not yet in the bank's own count.
    expect(balances(a, ["2026-07-30", "2026-07-31"])).toEqual([
      ["2026-07-30", 1_000_500, 1_000_500],
      ["2026-07-31", 1_000_500 - AMOUNT, 1_000_500],
    ]);
    expect(statement(a, "2026-07", "2026-06-30", "2026-07-31", 1_000_500, [["2026-07-10", 700]])).toEqual(["imported"]);
    expect(overdue(paid.movement_id!)).toEqual([]); // August, where it can still post, is not on file
    expect(statement(a, "2026-08", "2026-07-31", "2026-08-31", 1_001_200, [["2026-08-03", -AMOUNT]])).toEqual(["imported"]);
    expect(paymentRows(a)).toEqual([{ occurred_on: "2026-07-31", bank_day: "2026-08-03" }]);
    expect(db.prepare(`SELECT confirmed_on, confirmed_source FROM santander_synthetic_cc_payment_transfers WHERE movement_id = ?`).get(paid.movement_id)).toEqual({
      confirmed_on: "2026-08-03",
      confirmed_source: "cartola",
    });
    expect(statement(a, "2026-09", "2026-08-31", "2026-09-30", 1_001_200 - AMOUNT, [["2026-09-10", 200]])).toEqual(["imported"]);
    expect(receive(a, "2026-07-31")).toMatchObject({ envelope: "duplicate" });
  }));

  it("ends in the same balances wherever the receipt comes among the cartolas", inRollback(() => {
    const run = (a: Account, receiptAfter: "june" | "july" | "august") => {
      expect(statement(a, "2026-06", "2026-05-29", "2026-06-30", 1_000_000, [["2026-06-10", 500]])).toEqual(["imported"]);
      if (receiptAfter === "june") expect(receive(a, "2026-07-31")).toMatchObject({ status: "synthesized" });
      expect(statement(a, "2026-07", "2026-06-30", "2026-07-31", 1_000_500, [["2026-07-10", 700]])).toEqual(["imported"]);
      if (receiptAfter === "july") expect(receive(a, "2026-07-31")).toMatchObject({ status: "synthesized" });
      expect(statement(a, "2026-08", "2026-07-31", "2026-08-31", 1_001_200, [["2026-08-03", -AMOUNT]])).toEqual(["imported"]);
      if (receiptAfter === "august") expect(receive(a, "2026-07-31")).toMatchObject({ status: "redated" });
      expect(statement(a, "2026-09", "2026-08-31", "2026-09-30", 1_001_200 - AMOUNT, [["2026-09-10", 200]])).toEqual(["imported"]);
      return { rows: paymentRows(a), balances: balances(a, CLOSING_DAYS).map(([, shown, bank]) => [shown, bank]) };
    };
    const receiptFirst = rolledBack(() => run(account("checking"), "june"));
    expect(receiptFirst).toEqual(rolledBack(() => run(account("checking"), "july")));
    expect(receiptFirst).toEqual(run(account("demand_deposit"), "august"));
    expect(receiptFirst.rows).toEqual([{ occurred_on: "2026-07-31", bank_day: "2026-08-03" }]);
    expect(receiptFirst.balances).toEqual([
      [1_001_200, 1_001_200],
      [1_001_200 - AMOUNT, 1_001_200],
      [1_001_200 - AMOUNT, 1_001_200 - AMOUNT],
      [1_001_200 - AMOUNT, 1_001_200 - AMOUNT],
      [1_001_400 - AMOUNT, 1_001_400 - AMOUNT],
    ]);
  }));

  it("paid mid-month, in either order: its month's cartola confirms it once, on the bank's day", inRollback(() => {
    const run = (a: Account, receiptFirst: boolean) => {
      expect(statement(a, "2026-07", "2026-06-30", "2026-07-31", 1_000_000, [["2026-07-10", 500]])).toEqual(["imported"]);
      // Paid Thursday 08-06 after the cutoff: the bank dates it Friday 08-07.
      if (receiptFirst) expect(receive(a, PAID_ON)).toMatchObject({ status: "synthesized" });
      expect(statement(a, "2026-08", "2026-07-31", "2026-08-31", 1_000_500, [["2026-08-07", -AMOUNT], ["2026-08-20", 300]])).toEqual(["imported"]);
      if (!receiptFirst) expect(receive(a, PAID_ON)).toMatchObject({ status: "redated" });
      expect(statement(a, "2026-09", "2026-08-31", "2026-09-30", 1_000_800 - AMOUNT, [["2026-09-10", 200]])).toEqual(["imported"]);
      return { rows: paymentRows(a), balances: balances(a, ["2026-08-05", PAID_ON, "2026-08-07", "2026-08-31"]).map(([, shown, bank]) => [shown, bank]) };
    };
    const receiptFirst = run(account("checking"), true);
    expect(receiptFirst).toEqual(run(account("demand_deposit"), false));
    expect(receiptFirst.rows).toEqual([{ occurred_on: PAID_ON, bank_day: "2026-08-07" }]);
    expect(receiptFirst.balances).toEqual([
      [1_000_500, 1_000_500],
      [1_000_500 - AMOUNT, 1_000_500],
      [1_000_500 - AMOUNT, 1_000_500 - AMOUNT],
      [1_000_800 - AMOUNT, 1_000_800 - AMOUNT],
    ]);
  }));

  it("a payment the bank never lists stays out of its count: later cartolas import, and it is overdue", inRollback(() => {
    const a = account("checking");
    expect(statement(a, "2026-07", "2026-06-30", "2026-07-31", 1_000_000, [["2026-07-10", 500]])).toEqual(["imported"]);
    const paid = receive(a, PAID_ON);
    expect(paid).toMatchObject({ status: "synthesized" });
    expect(statement(a, "2026-08", "2026-07-31", "2026-08-31", 1_000_500, [["2026-08-20", 300]])).toEqual(["imported"]);
    expect(statement(a, "2026-09", "2026-08-31", "2026-09-30", 1_000_800, [["2026-09-10", 200]])).toEqual(["imported"]);
    expect(overdue(paid.movement_id!)).toHaveLength(1);
    expect(balances(a, ["2026-09-30"])).toEqual([["2026-09-30", 1_001_000 - AMOUNT, 1_001_000]]);
  }));

  it("a payment no bank document has confirmed opens no month of the account's bank timeline", inRollback(() => {
    const a = account("checking");
    expect(statement(a, "2026-06", "2026-05-29", "2026-06-30", 1_000_000, [["2026-06-10", 500]])).toEqual(["imported"]);
    expect(statement(a, "2026-07", "2026-06-30", "2026-07-31", 1_000_500, [["2026-07-10", 700]])).toEqual(["imported"]);
    expect(receive(a, "2026-08-31")).toMatchObject({ status: "synthesized" });
    expect(checkingTimelineMonthKeys(a.id)).toEqual(["2026-06", "2026-07"]);
    // Posted on Tuesday 09-01: September is its month, not August.
    expect(statement(a, "2026-09", "2026-08-31", "2026-09-30", 1_001_200, [["2026-09-01", -AMOUNT]])).toEqual(["imported"]);
    expect(checkingTimelineMonthKeys(a.id)).toEqual(["2026-06", "2026-07", "2026-09"]);
  }));

  /** The credit's row on the account and whether its mail record is confirmed. */
  const creditRow = (a: Account, movementId: number, table: string) => ({
    occurred_on: (movement(movementId) as { occurred_on: string }).occurred_on,
    bank_day: bankPostedOn(movementId, a.id),
    confirmed_on: (db.prepare(`SELECT confirmed_on FROM ${table} WHERE movement_id = ?`).get(movementId) as { confirmed_on: string | null }).confirmed_on,
  });

  it("a Fintual withdrawal paid on a cartola's closing day: both cartolas import and the next one confirms it", inRollback(() => {
    const a = account("checking");
    // Any other account stands in for the goal the money left.
    const goal = account("demand_deposit");
    expect(statement(a, "2026-06", "2026-05-29", "2026-06-30", 1_000_000, [["2026-06-10", 500]])).toEqual(["imported"]);
    // The mail says paid on Friday 07-31; the bank lists the credit on Monday 08-03.
    const retiro = insertMovement({ fromAccountId: goal.id, toAccountId: a.id, amount: AMOUNT, currency: "clp", occurredOn: "2026-07-31", note: "vitest retiro", evidence: APP_EVIDENCE });
    recordSyntheticRetiroTransfer(retiro, "<vitest-closing-day-retiro@test>", AMOUNT, "2026-07-31");
    expect(balances(a, ["2026-07-31"])).toEqual([["2026-07-31", 1_000_500 + AMOUNT, 1_000_500]]);
    expect(statement(a, "2026-07", "2026-06-30", "2026-07-31", 1_000_500, [["2026-07-10", 700]])).toEqual(["imported"]);
    expect(statement(a, "2026-08", "2026-07-31", "2026-08-31", 1_001_200, [["2026-08-03", AMOUNT]])).toEqual(["imported"]);
    expect(creditRow(a, retiro, "fintual_synthetic_retiro_transfers")).toEqual({ occurred_on: "2026-07-31", bank_day: "2026-08-03", confirmed_on: "2026-08-03" });
    expect(balances(a, ["2026-07-31", "2026-08-03"])).toEqual([
      ["2026-07-31", 1_001_200 + AMOUNT, 1_001_200],
      ["2026-08-03", 1_001_200 + AMOUNT, 1_001_200 + AMOUNT],
    ]);
    expect(statement(a, "2026-09", "2026-08-31", "2026-09-30", 1_001_200 + AMOUNT, [["2026-09-10", 200]])).toEqual(["imported"]);
  }));

  it("a transfer written from its mail on a cartola's closing day: both cartolas import and the next one confirms it", inRollback(() => {
    const a = account("checking");
    expect(statement(a, "2026-06", "2026-05-29", "2026-06-30", 1_000_000, [["2026-06-10", 500]])).toEqual(["imported"]);
    // Mailed on Friday 07-31 after the cutoff; the bank lists the credit on Monday 08-03.
    const messageId = "<vitest-closing-day-notice@test>";
    storeBankTransferNotices({
      issuer: "bancochile",
      notices: [
        {
          message_id: messageId,
          sent_at_chile: "2026-07-31 20:19",
          subject: "Transferencias de Fondos de Juan Perez",
          kind: "incoming",
          date: "2026-07-31",
          amount: AMOUNT,
          from: { name: "Juan Perez", rut: null, bank: "Banco de Chile", account_type: null, account_number: null, email: null },
          to: { name: "Ana Rojas", rut: "11.111.111-1", bank: "Banco Santander", account_type: null, account_number: a.number, email: null },
          comment: null,
          scheduled: false,
        },
      ],
    });
    const credit = insertMovement({ accountId: a.id, amount: AMOUNT, currency: "clp", occurredOn: "2026-07-31", note: "vitest transfer notice", evidence: { kind: "mail_rebuilt", documentKey: null } });
    db.prepare(`INSERT INTO transfer_notice_movements (message_id, movement_id, account_id, amount, notice_date) VALUES (?, ?, ?, ?, '2026-07-31')`).run(messageId, credit, a.id, AMOUNT);
    expect(balances(a, ["2026-07-31"])).toEqual([["2026-07-31", 1_000_500 + AMOUNT, 1_000_500]]);
    expect(statement(a, "2026-07", "2026-06-30", "2026-07-31", 1_000_500, [["2026-07-10", 700]])).toEqual(["imported"]);
    expect(statement(a, "2026-08", "2026-07-31", "2026-08-31", 1_001_200, [["2026-08-03", AMOUNT]])).toEqual(["imported"]);
    expect(creditRow(a, credit, "transfer_notice_movements")).toEqual({ occurred_on: "2026-07-31", bank_day: "2026-08-03", confirmed_on: "2026-08-03" });
    expect(balances(a, ["2026-08-03"])).toEqual([["2026-08-03", 1_001_200 + AMOUNT, 1_001_200 + AMOUNT]]);
    expect(statement(a, "2026-09", "2026-08-31", "2026-09-30", 1_001_200 + AMOUNT, [["2026-09-10", 200]])).toEqual(["imported"]);
  }));

  const CARD_PAYMENT_TEXT = "Traspaso Internet a T. Crédito";
  /** A card whose statement prints the payment only in its header, dated `headerDay`. */
  const cardBillingPaymentOn = (last4: string, headerDay: string): number => {
    const card = createTempCardMaster({ issuer: "santander", last4, key: `vitest-receipt-transfer-${last4}` });
    db.prepare(
      `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, period_from, period_to, card_last4, layout, currency,
         monto_pagado_anterior_minor, monto_pagado_anterior_date)
       VALUES (?, 'A', ?, '20/08/2026', '21/07/2026', '20/08/2026', ?, 'compact', 'clp', ?, ?)`
    ).run(card, `vitest-receipt-transfer ${last4}.pdf`, last4, -AMOUNT, headerDay);
    return card;
  };
  /** Converts the account's card-payment debit and its card evidence into one transfer; returns its id. */
  const convertPayment = (a: Account): number => {
    const candidates = listCcPaymentMirrorCandidates().filter((c) => c.out.account_id === a.id);
    expect(candidates.map((c) => c.blocked_reason)).toEqual([null]);
    const { converted } = convertCcPaymentMirrors(
      candidates.map((c) => ({ out_movement_id: c.out.movement_id, statement_id: c.evidence.statement_id, statement_line_id: c.evidence.statement_line_id }))
    );
    return converted[0]!.transfer_movement_id;
  };

  it("whose debit the mirror already made a transfer on the card's day: moved to the payment day, never left waiting", inRollback(() => {
    const a = account("checking");
    const card = cardBillingPaymentOn("7782", "2026-08-10");
    // Paid Thursday 08-06 after the cutoff: the bank dates the debit Friday 08-07, the statement header says 08-10.
    expect(statement(a, "2026-08", "2026-07-31", "2026-08-31", 1_000_000, [["2026-08-07", -AMOUNT, CARD_PAYMENT_TEXT]])).toEqual(["imported"]);
    const transfer = convertPayment(a);
    expect(paymentRows(a)).toEqual([{ occurred_on: "2026-08-10", bank_day: "2026-08-07" }]);

    const before = written();
    const settled = receive(a, PAID_ON, "7782");
    expect(settled).toMatchObject({ envelope: "applied", retry: false, status: "redated", movement_id: transfer });
    expect(written().slice(0, 4)).toEqual(before.slice(0, 4));
    // The pair is still the statement's payment of 08-10, and is not offered a second time.
    expect(paymentRows(a)).toEqual([{ occurred_on: PAID_ON, bank_day: "2026-08-07" }]);
    expect(ccPaymentPairingsWithoutEvidence(card)).toEqual([]);
    expect(listCcPaymentPairings(card).map((p) => p.pago_iso)).toEqual(["2026-08-10"]);
    expect(listCcPaymentMirrorCandidates().filter((c) => c.evidence.cc_account_id === card)).toEqual([]);
    expect(statement(a, "2026-09", "2026-08-31", "2026-09-30", 1_000_000 - AMOUNT, [["2026-09-10", 200]])).toEqual(["imported"]);
  }));

  it("whose debit the mirror already made a transfer, on an account no bank document covers: no second payment", inRollback(() => {
    const a = account("checking");
    cardBillingPaymentOn("7783", "2026-08-10");
    insertMovement({ accountId: a.id, amount: -AMOUNT, currency: "clp", occurredOn: "2026-08-07", note: `vitest|${CARD_PAYMENT_TEXT}|coverage`, evidence: APP_EVIDENCE });
    const transfer = convertPayment(a);
    expect(bankDocumentsSettledThrough(a.id)).toBeNull();

    const before = written();
    expect(receive(a, PAID_ON, "7783")).toMatchObject({ status: "redated", movement_id: transfer, retry: false });
    expect(written().slice(0, 4)).toEqual(before.slice(0, 4));
    expect(paymentRows(a)).toEqual([{ occurred_on: PAID_ON, bank_day: "2026-08-07" }]);
  }));

  /** What is left of the payment to explain: debits the mirror would offer, planted lines waiting for a document. */
  const leftToPair = (a: Account, card: number) => [
    ...listCcPaymentMirrorCandidates().filter((c) => c.out.account_id === a.id),
    ...(db.prepare(`SELECT line_id FROM cc_planted_payment_lines WHERE account_id = ?`).all(card) as object[]),
  ];

  it("whose debit is listed but not converted yet makes it the payment, on the payment day: the card's statement bills it, and no debit is left to pair", inRollback(() => {
    const a = account("checking");
    const card = cardBillingPaymentOn("7786", "2026-08-10");
    expect(statement(a, "2026-08", "2026-07-31", "2026-08-31", 1_000_000, [["2026-08-07", -AMOUNT, CARD_PAYMENT_TEXT]])).toEqual(["imported"]);
    expect(receive(a, PAID_ON, "7786")).toMatchObject({ status: "redated" });
    expect(paymentRows(a)).toEqual([{ occurred_on: PAID_ON, bank_day: "2026-08-07" }]);
    expect(leftToPair(a, card)).toEqual([]);
    expect(statement(a, "2026-09", "2026-08-31", "2026-09-30", 1_000_000 - AMOUNT, [["2026-09-10", 200]])).toEqual(["imported"]);
  }));

  it("whose debit is already on the payment day makes it the payment too", inRollback(() => {
    const a = account("checking");
    const card = cardBillingPaymentOn("7787", "2026-08-10");
    // Paid Friday 08-07 before the cutoff: the bank posts it that day, the statement header says 08-10.
    expect(statement(a, "2026-08", "2026-07-31", "2026-08-31", 1_000_000, [["2026-08-07", -AMOUNT, CARD_PAYMENT_TEXT]])).toEqual(["imported"]);
    expect(receive(a, "2026-08-07", "7787")).toMatchObject({ status: "already_dated" });
    expect(paymentRows(a)).toEqual([{ occurred_on: "2026-08-07", bank_day: "2026-08-07" }]);
    expect(leftToPair(a, card)).toEqual([]);
  }));

  /** A receipt of the account's payment of AMOUNT to the card, applied under its own mail. */
  const apply = (a: Account, paidOn: string, last4: string, mail: string) =>
    applyPaymentReceipt({ kind: "clp", paid_from_account_id: a.id, paid_on: paidOn, amount_clp: AMOUNT, amount_usd: null, card_last4: last4 }, `<vitest-claim-${mail}@test>`);
  const payTo = (a: Account, card: number, occurredOn: string) =>
    insertMovement({ fromAccountId: a.id, toAccountId: card, amount: AMOUNT, currency: "clp", occurredOn, note: "vitest pago tarjeta", flowKind: "pago_tarjeta", evidence: APP_EVIDENCE });

  it("two equal payments on consecutive days, one transfer on file: each receipt stands for its own payment", inRollback(() => {
    const a = account("checking");
    const card = createTempCardMaster({ issuer: "santander", last4: "7788", key: "vitest-receipt-claim-7788" });
    const transfer = payTo(a, card, "2026-08-07");
    expect(apply(a, PAID_ON, "7788", "first")).toMatchObject({ status: "redated", movement_id: transfer });
    // The second receipt does not take the first one's transfer back to its own day.
    const second = apply(a, "2026-08-07", "7788", "second");
    expect(second.status).toBe("synthesized");
    expect(second.movement_id).not.toBe(transfer);
    expect(paymentRows(a)).toEqual([
      { occurred_on: PAID_ON, bank_day: "2026-08-07" },
      { occurred_on: "2026-08-07", bank_day: "2026-08-07" },
    ]);
    // Each resend finds its own payment.
    expect(apply(a, PAID_ON, "7788", "first")).toMatchObject({ status: "already_dated", movement_id: transfer });
    expect(apply(a, "2026-08-07", "7788", "second")).toMatchObject({ status: "already_dated", movement_id: second.movement_id });
  }));

  it("two debits no receipt stands for yet: ambiguous, until the other receipt has taken its own", inRollback(() => {
    const a = account("checking");
    createTempCardMaster({ issuer: "santander", last4: "7789", key: "vitest-receipt-claim-7789" });
    const debit = (day: string) => insertMovement({ accountId: a.id, amount: -AMOUNT, currency: "clp", occurredOn: day, note: `vitest debit ${day}`, evidence: APP_EVIDENCE });
    const [first, second] = [debit(PAID_ON), debit("2026-08-07")];
    expect(apply(a, PAID_ON, "7789", "first")).toMatchObject({ status: "ambiguous", movement_id: null });
    expect(apply(a, "2026-08-07", "7789", "second")).toMatchObject({ status: "already_dated", movement_id: second });
    expect(apply(a, PAID_ON, "7789", "first")).toMatchObject({ status: "already_dated", movement_id: first });
  }));

  it("an equal payment to another card the same day is not this receipt's", inRollback(() => {
    const a = account("checking");
    createTempCardMaster({ issuer: "santander", last4: "7790", key: "vitest-receipt-claim-7790" });
    const other = payTo(a, createTempCardMaster({ issuer: "santander", last4: "7791", key: "vitest-receipt-claim-7791" }), PAID_ON);
    const paid = apply(a, PAID_ON, "7790", "this-card");
    expect(paid.status).toBe("synthesized");
    expect(paid.movement_id).not.toBe(other);
  }));

  it("the debit a receipt stands for, once the mirror makes it a transfer, is still that receipt's alone", inRollback(() => {
    const a = account("checking");
    cardBillingPaymentOn("7792", "2026-08-10");
    insertMovement({ accountId: a.id, amount: -AMOUNT, currency: "clp", occurredOn: "2026-08-07", note: `vitest|${CARD_PAYMENT_TEXT}|claim`, evidence: APP_EVIDENCE });
    expect(apply(a, PAID_ON, "7792", "first")).toMatchObject({ status: "redated" });
    const transfer = convertPayment(a);
    expect(apply(a, PAID_ON, "7792", "first")).toMatchObject({ status: "already_dated", movement_id: transfer });
    const second = apply(a, "2026-08-07", "7792", "second");
    expect(second.status).toBe("synthesized");
    expect(second.movement_id).not.toBe(transfer);
  }));

  it("already entered as a transfer on the bank's day: moved to the payment day, the bank's day kept", inRollback(() => {
    const a = account("checking");
    const card = createTempCardMaster({ issuer: "santander", last4: "7784", key: "vitest-receipt-transfer-7784" });
    expect(statement(a, "2026-07", "2026-06-30", "2026-07-31", 1_000_000, [["2026-07-10", 500]])).toEqual(["imported"]);
    const pay = (toAccountId: number, occurredOn: string) =>
      insertMovement({ fromAccountId: a.id, toAccountId, amount: AMOUNT, currency: "clp", occurredOn, note: "vitest pago tarjeta", flowKind: "pago_tarjeta", evidence: APP_EVIDENCE });
    const transfer = pay(card, "2026-08-07");
    // Neither a payment to another card nor one outside the posting window is this receipt's.
    pay(createTempCardMaster({ issuer: "santander", last4: "7785", key: "vitest-receipt-transfer-7785" }), "2026-08-07");
    pay(card, "2026-08-12");
    expect(statement(a, "2026-08", "2026-07-31", "2026-08-31", 1_000_500, [["2026-08-07", -AMOUNT], ["2026-08-07", -AMOUNT], ["2026-08-12", -AMOUNT]])).toEqual(["imported"]);

    expect(receive(a, PAID_ON, "7784")).toMatchObject({ status: "redated", movement_id: transfer, retry: false });
    expect(paymentRows(a)).toEqual([
      { occurred_on: PAID_ON, bank_day: "2026-08-07" },
      { occurred_on: "2026-08-07", bank_day: "2026-08-07" },
      { occurred_on: "2026-08-12", bank_day: "2026-08-12" },
    ]);
    expect(statement(a, "2026-09", "2026-08-31", "2026-09-30", 1_000_500 - 3 * AMOUNT, [["2026-09-10", 200]])).toEqual(["imported"]);
  }));

  it("two transfers that could be the payment: ambiguous, nothing moved", inRollback(() => {
    const a = account("checking");
    const card = createTempCardMaster({ issuer: "santander", last4: "7786", key: "vitest-receipt-transfer-7786" });
    for (const day of [PAID_ON, "2026-08-07"]) {
      insertMovement({ fromAccountId: a.id, toAccountId: card, amount: AMOUNT, currency: "clp", occurredOn: "2026-08-07", note: `vitest pago tarjeta ${day}`, flowKind: "pago_tarjeta", evidence: APP_EVIDENCE });
    }
    expect(receive(a, PAID_ON, "7786")).toMatchObject({ status: "ambiguous", movement_id: null });
    expect(paymentRows(a).map((r) => r.occurred_on)).toEqual(["2026-08-07", "2026-08-07"]);
  }));

  it("paid before a holiday of a year the calendar does not list: the debit of the next bank day is still found", inRollback(() => {
    // Thursday 2019-04-18, before Good Friday: the bank posted it on Monday 04-22.
    expect(chileHolidaysCoveredFromYear()).toBeGreaterThan(2019);
    const a = account("checking");
    expect(statement(a, "2019-04", "2019-03-29", "2019-04-30", 1_000_000, [["2019-04-22", -AMOUNT]])).toEqual(["imported"]);
    const settled = receive(a, "2019-04-18");
    expect(settled).toMatchObject({ status: "redated", retry: false });
    expect(paymentRows(a)).toEqual([{ occurred_on: "2019-04-18", bank_day: "2019-04-22" }]);
    // Friday 2018-09-14, before three holidays (Monday 17 to Wednesday 19): the bank posted it on Thursday 09-20.
    const threeHolidays = account("demand_deposit");
    expect(statement(threeHolidays, "2018-09", "2018-08-31", "2018-09-28", 1_000_000, [["2018-09-20", -AMOUNT]])).toEqual(["imported"]);
    expect(receive(threeHolidays, "2018-09-14")).toMatchObject({ status: "redated", retry: false });
    expect(paymentRows(threeHolidays)).toEqual([{ occurred_on: "2018-09-14", bank_day: "2018-09-20" }]);
  }));

  it("in a year the calendar does not list, a debit further than any run of closed days reaches is not the payment's", inRollback(() => {
    const far = account("demand_deposit");
    expect(statement(far, "2019-04", "2019-03-29", "2019-04-30", 1_000_000, [["2019-04-25", -AMOUNT]])).toEqual(["imported"]);
    waits(far, "2019-04-18");
  }));

  it("plants no card line when a statement on file already holds the payment", inRollback(() => {
    const card = createTempCardMaster({ issuer: "santander", last4: "7781", key: "vitest-planted-on-statement" });
    const st = Number(
      db
        .prepare(
          `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, period_from, period_to, card_last4, layout, currency)
           VALUES (?, 'A', 'vitest-planted 7781.pdf', '20/08/2026', '21/07/2026', '20/08/2026', '7781', 'compact', 'clp')`
        )
        .run(card).lastInsertRowid
    );
    const line = db.prepare(
      `INSERT INTO cc_statement_lines (statement_id, transaction_date, merchant, amount_minor, currency, installment_flag, dedupe_key)
       VALUES (?, ?, ?, ?, 'clp', 0, ?)`
    );
    line.run(st, "06/08/2026", "MONTO CANCELADO", -AMOUNT, "vitest-planted-on-statement|pago");
    line.run(st, "07/08/2026", "COMERCIO VITEST", 5_000, "vitest-planted-on-statement|compra");
    importStatementOnFile(card, [st]);
    const payments = () =>
      db
        .prepare(
          `SELECT l.merchant FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id
           WHERE s.account_id = ? AND ${minorAmountSql("l.amount_minor", "l.currency")} = ?`
        )
        .all(card, -AMOUNT);
    expect(receive(account("checking"), PAID_ON, "7781")).toMatchObject({ status: "synthesized" });
    expect(payments()).toEqual([{ merchant: "MONTO CANCELADO" }]);
    // Another payment of the same money, days after the statement's line: not that one.
    expect(receive(account("demand_deposit"), "2026-08-25", "7781")).toMatchObject({ status: "synthesized" });
    expect(payments()).toHaveLength(2);
  }));

  it("two equal payments days apart and one payment line on the statement: the line holds one, the other is planted", inRollback(() => {
    /** A card whose statement on file prints a payment line on each of `days`. */
    const cardBilling = (last4: string, days: string[]): number => {
      const card = createTempCardMaster({ issuer: "santander", last4, key: `vitest-one-line-${last4}` });
      const st = Number(
        db
          .prepare(
            `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, period_from, period_to, card_last4, layout, currency)
             VALUES (?, 'A', ?, '20/08/2026', '21/07/2026', '20/08/2026', ?, 'compact', 'clp')`
          )
          .run(card, `vitest-one-line ${last4}.pdf`, last4).lastInsertRowid
      );
      const line = db.prepare(
        `INSERT INTO cc_statement_lines (statement_id, transaction_date, merchant, amount_minor, currency, installment_flag, dedupe_key)
         VALUES (?, ?, ?, ?, 'clp', 0, ?)`
      );
      days.forEach((day, i) => line.run(st, `${day.slice(8)}/${day.slice(5, 7)}/${day.slice(0, 4)}`, "MONTO CANCELADO", -AMOUNT, `vitest-one-line|${last4}|${i}`));
      line.run(st, "07/08/2026", "COMERCIO VITEST", 5_000, `vitest-one-line|${last4}|compra`);
      importStatementOnFile(card, [st]);
      return card;
    };
    const paymentLines = (card: number) =>
      (
        db
          .prepare(
            `SELECT l.merchant FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id
             WHERE s.account_id = ? AND ${minorAmountSql("l.amount_minor", "l.currency")} = ? ORDER BY l.id`
          )
          .all(card, -AMOUNT) as { merchant: string }[]
      ).map((l) => l.merchant);
    const [first, second] = [account("checking"), account("demand_deposit")];

    // One line, dated 08-06: both payments are within its days, and it is one payment.
    const one = cardBilling("7787", [PAID_ON]);
    expect(receive(first, PAID_ON, "7787")).toMatchObject({ status: "synthesized" });
    expect(paymentLines(one)).toEqual(["MONTO CANCELADO"]);
    expect(receive(second, "2026-08-04", "7787")).toMatchObject({ status: "synthesized" });
    expect(paymentLines(one)).toEqual(["MONTO CANCELADO", "PAGO"]);

    // Two lines: each payment has its own, and nothing is planted.
    const two = cardBilling("7788", ["2026-08-04", PAID_ON]);
    expect(receive(first, "2026-08-05", "7788")).toMatchObject({ status: "synthesized" });
    expect(receive(second, "2026-08-03", "7788")).toMatchObject({ status: "synthesized" });
    expect(paymentLines(two)).toEqual(["MONTO CANCELADO", "MONTO CANCELADO"]);
  }));
});
