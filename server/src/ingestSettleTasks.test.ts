import { minorAmountSql } from "./moneySql.js";
import { randomUUID } from "node:crypto";
import type { IncomingWireNotice, TransferNotice, UtilityBill } from "nw-tracker-contracts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { recordBankListingRead } from "./bankDataCoverage.js";
import { storeBankTransferNotices } from "./bankTransferNotices.js";
import { checkingAccountId } from "./checkingCartolaImport.js";
import { importCheckingPartialMovements } from "./checkingPartialMovementsImport.js";
import { chileCalendarAddDays, chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";
import { storeIncomingWireNotices, storeWithdrawalRequests, withdrawalRequestFromNotification } from "./incomingWires.js";
import { runIngestTask } from "./ingestTasks.js";
import { bankPostedOn } from "./movementBankPostings.js";
import { assignPurchaseToRealEstateExpense, loadGastosLinesForRealEstateMatching } from "./realEstateExpenseMatching.js";
import { brokerNotification } from "./test/brokerNotificationFixtures.js";
import { READ_AFTER_ROWS } from "./test/listingFetch.js";
import { getVitestSantanderCcMasterAccountId, wipeVitestCcFixtureData } from "./test/vitestDbSeed.js";
import { transferNoticeMovementDeadlineYmd } from "./transferNoticeMovements.js";
import { storeUtilityBills } from "./utilityBillsApply.js";

/**
 * The settle tasks (`transfer_notices_settle`, `incoming_wires_settle`, `utility_bills_settle`) do,
 * with no send, what a send's handler does after it stores its rows: rows stored here are only
 * stored (never settled by a send), then the task pairs, books, re-dates and flags them.
 */

const DRY = { dry_run: true, recheck: false };
const RUN = { dry_run: false, recheck: false };

/** Moves the clock (Date only) to `ymd` 15:00 Chile for the next call. */
function onChileDay(ymd: string): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${ymd}T15:00:00-03:00`));
}

afterEach(() => {
  vi.useRealTimers();
});

describe("transfer_notices_settle", () => {
  const NUMBER = "00-999-99999-93";
  const NOTE_TAG = "VITEST ST";
  let account: number;
  let setAside: { number: string; issuer: string; currency: string }[] = [];
  let seq = 0;

  function notice(sent: string, amount: number, kind: "incoming" | "outgoing"): TransferNotice {
    seq += 1;
    const own = { name: "Ana Rojas", rut: "11.111.111-1", bank: "Banco Santander", account_type: "Cuenta Corriente", account_number: NUMBER, email: null };
    const other = { name: "COMUNIDAD VITEST ST", rut: "22.222.222-2", bank: "Banco Santander", account_type: "Cuenta Corriente", account_number: "777", email: null };
    return {
      message_id: `<vitest-st-${seq}-${Date.now()}@test>`,
      sent_at_chile: sent,
      subject: kind === "incoming" ? "Transferencias de Fondos de Comunidad" : "Comprobante Transferencia de fondos",
      kind,
      date: sent.slice(0, 10),
      amount,
      from: kind === "incoming" ? other : own,
      to: kind === "incoming" ? own : other,
      comment: null,
      scheduled: false,
    };
  }

  beforeEach(() => {
    account = checkingAccountId();
    setAside = db.prepare(`SELECT number, issuer, currency FROM bank_account_numbers WHERE account_id = ?`).all(account) as typeof setAside;
    db.prepare(`DELETE FROM bank_account_numbers WHERE account_id = ?`).run(account);
    db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'santander', ?, 'clp')`).run(account, NUMBER);
  });

  afterEach(() => {
    const written = (
      db.prepare(`SELECT movement_id FROM transfer_notice_movements WHERE message_id LIKE '<vitest-st-%' AND movement_id IS NOT NULL`).all() as {
        movement_id: number;
      }[]
    ).map((r) => r.movement_id);
    db.prepare(`DELETE FROM movement_transfer_notices WHERE message_id LIKE '<vitest-st-%'`).run();
    db.prepare(`DELETE FROM transfer_notice_movements WHERE message_id LIKE '<vitest-st-%'`).run();
    db.prepare(`DELETE FROM bank_transfer_notices WHERE message_id LIKE '<vitest-st-%'`).run();
    const tagged = (db.prepare(`SELECT id FROM movements WHERE note LIKE ?`).all(`%${NOTE_TAG}%`) as { id: number }[]).map((r) => r.id);
    for (const id of [...written, ...tagged]) {
      db.prepare(`DELETE FROM movement_bank_postings WHERE movement_id = ?`).run(id);
      db.prepare(`DELETE FROM movements WHERE id = ?`).run(id);
    }
    db.prepare(`DELETE FROM bank_account_numbers WHERE account_id = ? AND number = ?`).run(account, NUMBER);
    const restore = db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, ?, ?, ?)`);
    for (const r of setAside) restore.run(account, r.issuer, r.number, r.currency);
  });

  const occurredOn = (id: number) => (db.prepare(`SELECT occurred_on FROM movements WHERE id = ?`).get(id) as { occurred_on: string }).occurred_on;
  const pairedWith = (messageId: string) => db.prepare(`SELECT movement_id FROM movement_transfer_notices WHERE message_id = ?`).all(messageId);

  it("pairs a stored notice with the bank row that landed after it and re-dates the row, a dry run writing nothing", () => {
    const n = notice("2026-10-08 15:02", 43_821, "outgoing");
    storeBankTransferNotices({ issuer: "santander", notices: [n] });
    const description = `${NOTE_TAG} Transf a COMUNIDAD`;
    importCheckingPartialMovements(account, [{ occurred_on: "2026-10-09", description, amount_clp: -43_821, document_no: "" }], READ_AFTER_ROWS);
    const id = (db.prepare(`SELECT id FROM movements WHERE account_id = ? AND note LIKE ?`).get(account, `%|${description}%`) as { id: number }).id;

    const dry = runIngestTask("transfer_notices_settle", DRY);
    expect(dry).toMatchObject({ task: "transfer_notices_settle", ok: true });
    expect(dry.report.some((l) => l.includes(`movement ${id}, 2026-10-09 → 2026-10-08`))).toBe(true);
    expect(occurredOn(id)).toBe("2026-10-09");
    expect(pairedWith(n.message_id)).toEqual([]);

    const run = runIngestTask("transfer_notices_settle", RUN);
    expect(run.ok).toBe(true);
    expect(run.problems).toBeUndefined();
    expect(occurredOn(id)).toBe("2026-10-08");
    expect(bankPostedOn(id, account)).toBe("2026-10-09");
    expect(pairedWith(n.message_id)).toEqual([{ movement_id: id }]);

    // The same pairing again writes no row: an hourly settle that finds nothing new drops no cache.
    const loggedPairWrites = () =>
      (db.prepare(`SELECT COUNT(*) AS n FROM mark_input_changes WHERE source = 'movement_transfer_notices'`).get() as { n: number }).n;
    const before = loggedPairWrites();
    expect(runIngestTask("transfer_notices_settle", RUN).ok).toBe(true);
    expect(loggedPairWrites()).toBe(before);
    expect(pairedWith(n.message_id)).toEqual([{ movement_id: id }]);
  });

  it("writes a fresh notice's movement from the mail, and fails once the account's listing covers its deadline without it", () => {
    const today = chileCalendarTodayYmd();
    const n = notice(`${today} 11:02`, 41_303, "incoming");
    storeBankTransferNotices({ issuer: "santander", notices: [n] });
    const run = runIngestTask("transfer_notices_settle", RUN);
    expect(run.ok).toBe(true);
    // What it wrote is counted (the hourly poll's activity).
    expect(run.inserted).toBe(1);
    const written = db.prepare(`SELECT movement_id FROM transfer_notice_movements WHERE message_id = ?`).get(n.message_id) as { movement_id: number };
    expect(db.prepare(`SELECT account_id, ${minorAmountSql("amount_minor", "currency")} AS amount, occurred_on FROM movements WHERE id = ?`).get(written.movement_id)).toEqual({
      account_id: account,
      amount: 41_303,
      occurred_on: today,
    });
    expect(run.report.some((l) => l.includes(`movement written from the mail: ${written.movement_id}`))).toBe(true);

    // Days later, with no bank document answering for those days: nothing says the money is missing.
    onChileDay(chileCalendarAddDays(today, 10));
    expect(runIngestTask("transfer_notices_settle", RUN)).toMatchObject({ ok: true });
    // The account's daily listing was read on each of them and never showed it.
    const deadline = transferNoticeMovementDeadlineYmd(today)!;
    const reads = db.prepare(`SELECT read_on, listed_from FROM bank_listing_reads WHERE account_id = ?`).all(account) as { read_on: string; listed_from: string }[];
    try {
      for (let day = today; day <= deadline; day = chileCalendarAddDays(day, 1)) recordBankListingRead(account, day, []);
      const late = runIngestTask("transfer_notices_settle", RUN);
      expect(late.ok).toBe(false);
      expect(late.problems).toEqual([expect.stringContaining(`movement ${written.movement_id} ($41303, mailed ${today})`)]);
    } finally {
      db.prepare(`DELETE FROM bank_listing_reads WHERE account_id = ?`).run(account);
      const restore = db.prepare(`INSERT INTO bank_listing_reads (account_id, read_on, listed_from) VALUES (?, ?, ?)`);
      for (const r of reads) restore.run(account, r.read_on, r.listed_from);
    }
  });
});

describe("incoming_wires_settle", () => {
  const PREFIX = "<vitest-swire-";
  const DEST_NUMBER = "009988776600";
  const createdAccounts: number[] = [];
  let setAsideDollarAccounts: { account_id: number; issuer: string; number: string; currency: string }[] = [];
  let seq = 0;
  const id = (tag: string) => `${PREFIX}${tag}-${++seq}@test>`;

  function account(name: string, importKey: string | null): number {
    if (importKey) {
      const existing = db.prepare(`SELECT id FROM accounts WHERE import_key = ?`).get(importKey) as { id: number } | undefined;
      if (existing) return existing.id;
    }
    const group = db.prepare(`SELECT id FROM asset_groups ORDER BY id LIMIT 1`).get() as { id: number };
    const accountId = Number(
      db
        .prepare(`INSERT INTO accounts (asset_group_id, name, exclude_from_group_totals, created_at, import_key) VALUES (?, ?, 0, datetime('now'), ?)`)
        .run(group.id, name, importKey).lastInsertRowid
    );
    createdAccounts.push(accountId);
    return accountId;
  }

  const request = (o: { at: string; net: number; gross: number; due: string }) =>
    withdrawalRequestFromNotification(
      brokerNotification({
        kind: "withdrawal_requested",
        subject: "Retiro en dólares confirmado",
        occurred_at: o.at,
        amount: o.net,
        gross_amount: o.gross,
        currency: "usd",
        destination_account: DEST_NUMBER.replace(/^0+/, ""),
        due_on: o.due,
        message_id: id("req"),
      }),
      "fintual"
    );

  const wire = (date: string, amount: number): IncomingWireNotice => ({
    message_id: id("sec"),
    sent_at_chile: `${date} 12:30`,
    subject: "Envío de Transferencia",
    bank: "security",
    reported_by: "sending_bank",
    value_date: date,
    currency: "usd",
    amount,
    beneficiary: { bank: "santander", account: DEST_NUMBER.replace(/^0+/, ""), name: "VITEST CLIENT" },
    ordering: { name: "FINTUAL ADM. GENERAL DE FONDOS S. A.", account: "100000001", bank: "security" },
    reference: "OPS0000002",
    remittance: "/RFB/RETIRO USD",
  });

  let santanderUsd = 0;
  beforeAll(() => {
    account("vitest Fintual USD", "import:panel|kind=usd|key=fintual_usd");
    santanderUsd = account("vitest Santander USD (settle)", null);
    setAsideDollarAccounts = db
      .prepare(`SELECT account_id, issuer, number, currency FROM bank_account_numbers WHERE issuer = 'santander' AND currency = 'usd'`)
      .all() as typeof setAsideDollarAccounts;
    db.prepare(`DELETE FROM bank_account_numbers WHERE issuer = 'santander' AND currency = 'usd'`).run();
    db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'santander', ?, 'usd')`).run(santanderUsd, DEST_NUMBER);
  });

  afterEach(() => {
    const arrivals = db.prepare(`SELECT id FROM pending_arrivals WHERE source_ref LIKE ?`).all(`${PREFIX}%`) as { id: number }[];
    for (const a of arrivals) db.prepare(`DELETE FROM app_messages WHERE condition_key = ?`).run(`pending-arrival:${a.id}`);
    db.prepare(`DELETE FROM pending_arrivals WHERE source_ref LIKE ?`).run(`${PREFIX}%`);
    db.prepare(`DELETE FROM incoming_wire_booking_notices WHERE notice_message_id LIKE ?`).run(`${PREFIX}%`);
    const movements = db
      .prepare(`SELECT transfer_movement_id AS t, fee_movement_id AS f FROM incoming_wire_bookings WHERE request_message_id LIKE ?`)
      .all(`${PREFIX}%`) as { t: number | null; f: number | null }[];
    db.prepare(`DELETE FROM incoming_wire_bookings WHERE request_message_id LIKE ?`).run(`${PREFIX}%`);
    for (const m of movements) for (const mid of [m.t, m.f]) if (mid != null) db.prepare(`DELETE FROM movements WHERE id = ?`).run(mid);
    db.prepare(`DELETE FROM broker_withdrawal_requests WHERE message_id LIKE ?`).run(`${PREFIX}%`);
    db.prepare(`DELETE FROM incoming_wire_notices WHERE message_id LIKE ?`).run(`${PREFIX}%`);
  });

  afterAll(() => {
    db.prepare(`DELETE FROM bank_account_numbers WHERE number = ?`).run(DEST_NUMBER);
    const restore = db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, ?, ?, ?)`);
    for (const r of setAsideDollarAccounts) restore.run(r.account_id, r.issuer, r.number, r.currency);
    for (const a of createdAccounts) {
      db.prepare(`DELETE FROM movements WHERE account_id = ? OR from_account_id = ? OR to_account_id = ?`).run(a, a, a);
      db.prepare(`DELETE FROM accounts WHERE id = ?`).run(a);
    }
  });

  const bookings = (requestId: string) =>
    db.prepare(`SELECT transfer_movement_id FROM incoming_wire_bookings WHERE request_message_id = ?`).all(requestId) as { transfer_movement_id: number }[];

  it("books a stored request a stored wire pays, a dry run writing nothing", () => {
    const req = request({ at: "2097-10-05T22:22:33Z", net: 812.4, gross: 822.4, due: "2097-10-08" });
    storeWithdrawalRequests([req]);
    storeIncomingWireNotices([wire("2097-10-08", 812.4)]);

    const dry = runIngestTask("incoming_wires_settle", DRY);
    expect(dry.ok).toBe(true);
    expect(dry.inserted).toBeUndefined();
    expect(dry.report.some((l) => l.includes("would write") && l.includes("2097-10-08 USD 812.4"))).toBe(true);
    expect(bookings(req.message_id)).toEqual([]);

    const run = runIngestTask("incoming_wires_settle", RUN);
    expect(run.ok).toBe(true);
    expect(run.inserted).toBe(1);
    const [booked] = bookings(req.message_id);
    expect(db.prepare(`SELECT to_account_id, ${minorAmountSql("amount_minor", "currency")} AS amount, currency, occurred_on FROM movements WHERE id = ?`).get(booked!.transfer_movement_id)).toEqual({
      to_account_id: santanderUsd,
      amount: 812.4,
      currency: "usd",
      occurred_on: "2097-10-08",
    });
    // Settled once: another run books nothing more.
    expect(runIngestTask("incoming_wires_settle", RUN)).toMatchObject({ ok: true, inserted: 0 });
    expect(bookings(req.message_id)).toHaveLength(1);
  });

  it("fails on a request 3 days past its pay day with no wire", () => {
    const req = request({ at: "2001-03-01T15:00:00Z", net: 100, gross: 110, due: "2001-03-05" });
    storeWithdrawalRequests([req]);
    const run = runIngestTask("incoming_wires_settle", RUN);
    expect(run.ok).toBe(false);
    expect(run.problems).toEqual([expect.stringContaining(`withdrawal request ${req.message_id} of 100 due 2001-03-05`)]);
  });
});

describe("utility_bills_settle", () => {
  const PLACE_SLUG = "vitest_settle_place";
  const SOURCE = "vitest-settle-bills.pdf";
  const ACCOUNT = "000888001-1";
  let placeId = 0;

  const bill = (over: Partial<UtilityBill>): UtilityBill => ({
    provider: "enel",
    service: "electricity",
    service_account: ACCOUNT,
    bill_number: `8${Math.floor(Math.random() * 1e9)}`,
    issued_on: "2038-10-05",
    amount: 38_301,
    due_on: "2038-10-21",
    period_from: "2038-09-02",
    period_to: "2038-10-01",
    next_period: null,
    kwh: 181,
    m3: null,
    estimated_reading: false,
    message_id: `<${randomUUID()}@example.test>`,
    ...over,
  });

  /** A one-shot card line on the fixture master; returns its purchase key. */
  function cardLine(merchant: string, ddmmyyyy: string, amount: number): string {
    const accountId = getVitestSantanderCcMasterAccountId()!;
    const [, mm, yyyy] = ddmmyyyy.split("/");
    const close = `${String(new Date(Date.UTC(Number(yyyy), Number(mm), 0)).getUTCDate()).padStart(2, "0")}/${mm}/${yyyy}`;
    const statementId = Number(
      db
        .prepare(
          `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, period_from, period_to, card_last4, layout, currency)
           VALUES (?, 'santander', ?, ?, '01/01/2038', ?, '0000', 'compact', 'clp')`
        )
        .run(accountId, `${SOURCE}-${yyyy}-${mm}`, close, close).lastInsertRowid
    );
    const parserRowId = `vitest-settle-${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    db.prepare(
      `INSERT INTO cc_statement_lines (statement_id, transaction_date, merchant, amount_minor, installment_flag, parser_row_id, dedupe_key)
       VALUES (?, ?, ?, ?, 0, ?, ?)`
    ).run(statementId, ddmmyyyy, merchant, amount, parserRowId, `vitest-settle-dedupe-${parserRowId}`);
    const line = loadGastosLinesForRealEstateMatching().find((l) => l.merchant === merchant && l.amount_clp === amount);
    if (!line) throw new Error(`fixture line ${merchant} ${amount} is not a gastos line`);
    return line.purchase_key;
  }

  const stored = (b: UtilityBill) =>
    db.prepare(`SELECT expense_entry_id, settled_at FROM utility_bills WHERE provider = ? AND bill_number = ?`).get(b.provider, b.bill_number) as {
      expense_entry_id: number | null;
      settled_at: string | null;
    };

  beforeAll(() => {
    if (getVitestSantanderCcMasterAccountId() == null) throw new Error("vitest CC fixture master missing");
    db.prepare(`INSERT OR IGNORE INTO expense_groups (slug, label, sort_order) VALUES ('real_estate', 'Inmuebles', 0)`).run();
    const group = db.prepare(`SELECT id FROM expense_groups WHERE slug = 'real_estate'`).get() as { id: number };
    db.prepare(`INSERT OR IGNORE INTO expense_accounts (group_id, slug, label, sort_order) VALUES (?, ?, ?, 999)`).run(group.id, PLACE_SLUG, PLACE_SLUG);
    placeId = (db.prepare(`SELECT id FROM expense_accounts WHERE group_id = ? AND slug = ?`).get(group.id, PLACE_SLUG) as { id: number }).id;
    db.prepare(`INSERT OR REPLACE INTO utility_service_accounts (provider, service_account, expense_account_id) VALUES ('enel', ?, ?)`).run(ACCOUNT, placeId);
  });

  afterAll(() => {
    db.prepare(`DELETE FROM utility_bills WHERE provider = 'enel' AND service_account = ?`).run(ACCOUNT);
    db.prepare(`DELETE FROM utility_service_accounts WHERE expense_account_id = ?`).run(placeId);
    db.prepare(`DELETE FROM expense_entries WHERE expense_account_id = ?`).run(placeId);
    db.prepare(`DELETE FROM expense_accounts WHERE id = ?`).run(placeId);
    wipeVitestCcFixtureData();
  });

  it("files a stored bill once its charge is in, a dry run writing nothing", () => {
    const b = bill({});
    storeUtilityBills([b]);
    expect(runIngestTask("utility_bills_settle", RUN).report).toEqual([expect.stringContaining(`${b.bill_number} $38301: waiting`)]);
    const key = cardLine("ENEL DISTRIBUCION CHILE", "15/10/2038", 38_301);

    const dry = runIngestTask("utility_bills_settle", DRY);
    expect(dry.ok).toBe(true);
    expect(dry.report.some((l) => l.includes(`${b.bill_number} $38301: created`))).toBe(true);
    expect(stored(b)).toEqual({ expense_entry_id: null, settled_at: null });

    const run = runIngestTask("utility_bills_settle", RUN);
    expect(run).toMatchObject({ ok: true, inserted: 1 });
    expect(dry.inserted).toBeUndefined();
    const settled = stored(b);
    expect(settled.settled_at).not.toBeNull();
    expect(db.prepare(`SELECT expense_account_id, category, kwh FROM expense_entries WHERE id = ?`).get(settled.expense_entry_id)).toEqual({
      expense_account_id: placeId,
      category: "electricidad",
      kwh: 181,
    });
    expect(key).toBeTruthy();
  });

  it("fails on a recent bill whose charge is overdue, and only lists an old one", () => {
    const b = bill({ amount: 38_302, issued_on: "2038-11-05", due_on: "2038-11-20", period_from: "2038-10-02", period_to: "2038-11-01" });
    storeUtilityBills([b]);
    // Window: due + 20 days (2038-12-10); overdue 5 days past it.
    onChileDay("2038-12-20");
    const late = runIngestTask("utility_bills_settle", RUN);
    expect(late.ok).toBe(false);
    expect(late.problems).toEqual([expect.stringContaining(`${b.bill_number} $38302: overdue`)]);
    // Without alarms (the hourly poll) the overdue bill is reported, never failed on (a conflict still fails: next test).
    const quiet = runIngestTask("utility_bills_settle", { ...RUN, alarms: false });
    expect(quiet).toMatchObject({ ok: true, inserted: 0 });
    expect(quiet.problems).toBeUndefined();
    expect(quiet.report.some((l) => l.includes(`${b.bill_number} $38302: overdue`))).toBe(true);
    // Issued more than 75 days ago: still overdue, no longer failing.
    onChileDay("2039-01-25");
    const old = runIngestTask("utility_bills_settle", RUN);
    expect(old.ok).toBe(true);
    expect(old.report.some((l) => l.includes(`${b.bill_number} $38302: overdue`))).toBe(true);
  });

  it("fails on a bill that disagrees with its page, with or without alarms", () => {
    // The charge filed by hand under the place with another consumption than the bill prints.
    const key = cardLine("ENEL DISTRIBUCION CHILE", "14/12/2038", 38_303);
    assignPurchaseToRealEstateExpense({ purchaseKey: key, accountSlug: PLACE_SLUG, kind: "electricidad", billMonth: "2038-11", kwh: 100 });
    const b = bill({ amount: 38_303, kwh: 150, issued_on: "2038-12-05", due_on: "2038-12-21", period_from: "2038-11-02", period_to: "2038-12-01" });
    storeUtilityBills([b]);
    for (const o of [RUN, { ...RUN, alarms: false }]) {
      const run = runIngestTask("utility_bills_settle", o);
      expect(run.ok).toBe(false);
      expect(run.problems).toEqual([expect.stringContaining(`${b.bill_number} $38303: conflict`)]);
    }
  });
});
