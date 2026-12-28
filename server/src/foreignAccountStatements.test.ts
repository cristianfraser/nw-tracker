/**
 * A foreign account's statement against the ledger: what it writes, confirms and refuses, and what
 * its lines become (a broker's wire, a card payment). Each test runs in a savepoint of its own.
 */
import type { ForeignBankStatement, IncomingWireNotice } from "nw-tracker-contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { accountWithRoleOptional } from "./accountRoles.js";
import { applyBrokerNotifications } from "./brokerNotificationsApply.js";
import { recordManualCardPayment } from "./ccManualPayments.js";
import { resolveMasterAccountIdForImportCardLast4 } from "./ccConsolidatedCards.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { db } from "./db.js";
import { movementArrival } from "./flows/flowFirstSeen.js";
import { confirmForeignAccountMovements } from "./foreignAccountMovementsConfirm.js";
import { applyForeignBankStatements } from "./foreignAccountStatements.js";
import { pairForeignCardPayments } from "./foreignCardPayments.js";
import { applyIncomingWires } from "./incomingWires.js";
import { createMovementForAccount } from "./movementCreate.js";
import { createPanelAccount } from "./createPanelAccount.js";
import { convertMirrorPairs, undoMirrorConversion } from "./movementMirrorConvert.js";
import { brokerNotification } from "./test/brokerNotificationFixtures.js";

const NUMBER = "0055443322";
const ORDER = "200000000077";
type Move = { amount: number; wire?: string; description?: string };

/** A statement whose days hold these movements; the balances follow from the opening. */
function statement(o: { from: string; to: string; opening?: number; days: [string | string[], Move[]][]; document?: string }): ForeignBankStatement {
  let balance = o.opening ?? 0;
  const days = o.days.map(([day, movements]) => {
    for (const m of movements) balance = Math.round((balance + m.amount) * 100) / 100;
    return {
      dates: Array.isArray(day) ? day : [day],
      closing_balance: balance,
      movements: movements.map((m, i) => ({
        branch: "VITEST",
        description: m.description ?? (m.amount > 0 ? "Vitest abono" : "Vitest cargo"),
        document_no: `77${i}`,
        amount: m.amount,
        wire_reference: m.wire ?? null,
      })),
    };
  });
  return { document: o.document ?? `vitest ${o.to}.pdf`, period_from: o.from, period_to: o.to, opening_balance: o.opening ?? 0, closing_balance: balance, days };
}

const apply = (...statements: ForeignBankStatement[]) => applyForeignBankStatements({ account: { issuer: "santander", number: NUMBER }, statements });

function notice(o: { date: string; amount: number; account?: string | null }): IncomingWireNotice {
  return {
    message_id: `<vitest-fs-san-${o.date}@test>`,
    sent_at_chile: `${o.date} 13:10`,
    subject: "AVISO DE LIQUIDACION DE ORDEN DE PAGO RECIBIDA",
    bank: "santander",
    reported_by: "receiving_bank",
    value_date: o.date,
    currency: "usd",
    amount: o.amount,
    beneficiary: { bank: "santander", account: o.account === undefined ? NUMBER : o.account, name: null },
    ordering: { name: null, account: null, bank: null },
    reference: ORDER,
    remittance: null,
  };
}

const request = (o: { at: string; net: number; gross: number; due: string }) =>
  applyBrokerNotifications({
    broker: "fintual",
    notifications: [
      brokerNotification({
        kind: "withdrawal_requested",
        subject: "Retiro en dólares confirmado",
        occurred_at: o.at,
        amount: o.net,
        gross_amount: o.gross,
        currency: "usd",
        destination_account: NUMBER.replace(/^0+/, ""),
        due_on: o.due,
        message_id: "<vitest-fs-request@test>",
      }),
    ],
  });

type Row = { id: number; account_id: number | null; from_account_id: number | null; to_account_id: number | null; amount_minor: number; currency: string; occurred_on: string; flow_kind: string | null };
const rowsOf = (accountId: number) =>
  db
    .prepare(
      `SELECT id, account_id, from_account_id, to_account_id, amount_minor, currency, occurred_on, flow_kind FROM movements
       WHERE @a IN (account_id, from_account_id, to_account_id) ORDER BY occurred_on, id`
    )
    .all({ a: accountId }) as Row[];

let accountId = 0;
let card = 0;

const hand = (o: { amount: number; day: string; kind: string }) =>
  Number(
    db
      .prepare(`INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note, flow_kind) VALUES (?, ?, 'usd', ?, 'vitest hand entry', ?)`)
      .run(accountId, Math.round(o.amount * 100), o.day, o.kind).lastInsertRowid
  );

const dollars = (slug: string, bucket: "checking_accounts" | "cash_savings"): number =>
  createPanelAccount({
    account: { account_type: "foreign_cash", currency: "usd", name: slug, bucket_slug: bucket, category_slug: slug, exclude_from_group_totals: true },
  }).account_id;

beforeEach(() => {
  db.exec("SAVEPOINT vitest_foreign_statements");
  accountId = dollars("vitest_foreign_statements", "checking_accounts");
  if (accountWithRoleOptional("broker_cash", "fintual|usd") == null) {
    db.prepare(`UPDATE accounts SET import_key = 'import:panel|kind=usd|key=fintual_usd' WHERE id = ?`).run(dollars("vitest_fintual_dollars", "cash_savings"));
  }
  card = resolveMasterAccountIdForImportCardLast4("4321")!;
  db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'santander', ?, 'usd')`).run(accountId, NUMBER);
});
afterEach(() => {
  db.exec("ROLLBACK TO vitest_foreign_statements; RELEASE vitest_foreign_statements");
  clearAggregationCache();
});

describe("importing a foreign account's statement", () => {
  const march = () =>
    statement({ from: "2035-03-01", to: "2035-03-31", days: [["2035-03-05", [{ amount: 500.25 }]], ["2035-03-12", [{ amount: -100 }, { amount: -0.25 }]]] });

  it("writes its lines in coins of the currency, once", () => {
    const first = apply(march());
    expect(first.files).toEqual([expect.objectContaining({ status: "imported", movements_parsed: 3, movements_imported: 3, movements_confirmed: 0, problems: [] })]);
    expect(rowsOf(accountId).map((r) => [r.occurred_on, r.amount_minor, r.currency, r.flow_kind])).toEqual([
      ["2035-03-05", 50025, "usd", "deposit"],
      ["2035-03-12", 10000, "usd", "withdrawal"],
      ["2035-03-12", 25, "usd", "withdrawal"],
    ]);
    const evidence = db.prepare(`SELECT source_kind, stated_period, stated_branch FROM flow_evidence WHERE source_table = 'movements' AND source_row_id = ?`);
    expect(evidence.get(rowsOf(accountId)[0]!.id)).toEqual({ source_kind: "cartola", stated_period: "2035-03", stated_branch: "VITEST" });
    // The same document under another name is still the same one.
    expect(apply({ ...march(), document: "renamed.pdf" }).files[0]!.status).toBe("skipped_already_imported");
    expect(rowsOf(accountId)).toHaveLength(3);
  });

  it("confirms what is on file, a transfer or a row a person entered, and adds only the rest", () => {
    const typed = hand({ amount: 500.25, day: "2035-03-04", kind: "deposit" });
    const done = apply(march());
    expect(done.files[0]).toMatchObject({ status: "imported", movements_imported: 2, movements_confirmed: 1 });
    expect(rowsOf(accountId)[0]!.id).toBe(typed);
    expect(db.prepare(`SELECT posted_on FROM movement_bank_postings WHERE movement_id = ?`).get(typed)).toEqual({ posted_on: "2035-03-05" });
  });

  it("refuses whole a statement the ledger contradicts, naming the row it does not list", () => {
    const stray = hand({ amount: 40, day: "2035-03-03", kind: "deposit" });
    const before = rowsOf(accountId);
    const done = apply(march());
    expect(done.files[0]!.status).toBe("refused");
    expect(done.files[0]!.problems[0]).toContain(`movement(s) ${stray} (2035-03-03)`);
    expect(rowsOf(accountId)).toEqual(before);
  });

  it("opens with the money held before the first statement, until an earlier one arrives", () => {
    const april = statement({ from: "2035-04-01", to: "2035-04-30", opening: 400, days: [["2035-04-10", [{ amount: -50 }]]] });
    expect(apply(april).files[0]!.status).toBe("imported");
    expect(rowsOf(accountId)[0]).toMatchObject({ flow_kind: "opening_balance", amount_minor: 40000, occurred_on: "2035-03-31" });
    expect(apply(march()).files[0]!.status).toBe("imported");
    expect(rowsOf(accountId).map((r) => r.flow_kind)).toEqual(["deposit", "withdrawal", "withdrawal", "withdrawal"]);
  });

  it("refuses a statement after a missing one, and takes it once that one is on file", () => {
    apply(march());
    const april = statement({ from: "2035-04-01", to: "2035-04-30", opening: 400, days: [["2035-04-10", [{ amount: 100 }]]] });
    const may = statement({ from: "2035-05-01", to: "2035-05-31", opening: 500, days: [["2035-05-02", [{ amount: -500 }]]] });
    const early = apply(may);
    expect(early.files[0]!.status).toBe("refused");
    expect(early.files[0]!.problems[0]).toContain("between 2035-03-31 and 2035-05-01 are not on file");
    expect(apply(may, april).files.map((f) => f.status)).toEqual(["imported", "imported"]);
  });

  it("refuses an earlier statement that does not reach the one on file, and takes both once the months between arrive", () => {
    const april = statement({ from: "2035-04-01", to: "2035-04-30", opening: 400, days: [["2035-04-10", [{ amount: 100 }]]] });
    const may = statement({ from: "2035-05-01", to: "2035-05-31", opening: 500, days: [["2035-05-02", [{ amount: -500 }]]] });
    apply(may);
    const before = rowsOf(accountId);
    const early = apply(march());
    expect(early.files[0]!.status).toBe("refused");
    expect(early.files[0]!.problems[0]).toContain("between 2035-03-31 and 2035-05-01 are not on file");
    expect(rowsOf(accountId)).toEqual(before);
    // March waits for April within the same send, in whatever order they are listed.
    expect(apply(march(), april).files.map((f) => f.status)).toEqual(["imported", "imported"]);
    expect(rowsOf(accountId).some((r) => r.flow_kind === "opening_balance")).toBe(false);
  });

  it("refuses the same period stated differently, and an overlapping one", () => {
    apply(march());
    const other = statement({ from: "2035-03-01", to: "2035-03-31", days: [["2035-03-05", [{ amount: 1 }]]] });
    const over = statement({ from: "2035-03-15", to: "2035-04-15", opening: 400, days: [] });
    expect(apply(other, over).files.map((f) => f.status)).toEqual(["refused", "refused"]);
  });
});

describe("what the statement does not print", () => {
  const years = (days: [string, Move[]][]) =>
    statement({ from: "2034-10-20", to: "2036-10-30", days: days.map(([md, m]) => [[`2035-${md}`, `2036-${md}`], m]) });

  it("the year: waits until a wire's notice or a row on file says which", () => {
    const s = years([["10-08", [{ amount: 900, wire: ORDER }]], ["10-09", [{ amount: -900 }]]]);
    expect(apply(s).files[0]).toMatchObject({ status: "waiting", problems: [expect.stringContaining("2035-10-08 / 2036-10-08")] });
    applyIncomingWires({ notices: [notice({ date: "2036-10-08", amount: 900 })] });
    expect(apply(s).files[0]!.status).toBe("imported");
    expect(rowsOf(accountId).map((r) => r.occurred_on)).toEqual(["2036-10-08", "2036-10-09"]);
  });

  it("the year: the broker's request for that money says it, and the wire is booked with no mail of its own", () => {
    request({ at: "2036-10-05T22:22:33Z", net: 900, gross: 910, due: "2036-10-08" });
    expect(apply(years([["10-08", [{ amount: 900, wire: ORDER }]], ["10-09", [{ amount: -900 }]]])).files[0]!.status).toBe("imported");
    expect(rowsOf(accountId).map((r) => [r.occurred_on, r.to_account_id])).toEqual([["2036-10-08", accountId], ["2036-10-09", null]]);
  });

  it("the year: one row a person entered settles it", () => {
    const s = years([["10-08", [{ amount: 900 }]], ["10-09", [{ amount: -900 }]]]);
    hand({ amount: 900, day: "2036-10-08", kind: "deposit" });
    expect(apply(s).files[0]).toMatchObject({ status: "imported", movements_imported: 1, movements_confirmed: 1 });
  });

  it("the year: evidence no order of its days fits is refused, not waited for", () => {
    hand({ amount: 900, day: "2036-10-08", kind: "deposit" });
    hand({ amount: 900, day: "2035-10-09", kind: "withdrawal" });
    expect(apply(years([["10-08", [{ amount: 900 }]], ["10-09", [{ amount: -900 }]]])).files[0]).toMatchObject({
      status: "refused",
      problems: [expect.stringContaining("fit no dates")],
    });
  });

  it("the currency: documents that name two are a contradiction, refused and not waited for", () => {
    db.prepare(`DELETE FROM accounts WHERE id = ?`).run(accountId);
    applyIncomingWires({ notices: [notice({ date: "2035-03-05", amount: 900 }), { ...notice({ date: "2035-03-06", amount: 40 }), currency: "eur", reference: "200000000079" }] });
    const refused = apply(statement({ from: "2035-03-01", to: "2035-03-31", days: [["2035-03-05", [{ amount: 900 }]]] }));
    expect(refused).toMatchObject({ account_id: null, files: [{ status: "refused", problems: [expect.stringContaining("EUR")] }] });
  });

  it("the currency: a number two accounts could be is a person's to say", () => {
    db.prepare(`DELETE FROM bank_account_numbers WHERE account_id = ?`).run(accountId);
    dollars("vitest_foreign_statements_2", "checking_accounts");
    applyIncomingWires({ notices: [notice({ date: "2035-03-05", amount: 900 })] });
    expect(apply(statement({ from: "2035-03-01", to: "2035-03-31", days: [["2035-03-05", [{ amount: 900 }]]] })).files[0]).toMatchObject({
      status: "refused",
      problems: [expect.stringContaining("declare no number")],
    });
  });

  it("the currency: an undeclared number waits for a document that names it, which creates its account", () => {
    db.prepare(`DELETE FROM accounts WHERE id = ?`).run(accountId);
    const s = statement({ from: "2035-03-01", to: "2035-03-31", days: [["2035-03-05", [{ amount: 900, wire: ORDER }]]] });
    const waiting = apply(s);
    expect(waiting).toMatchObject({ account_id: null, files: [{ status: "waiting", problems: [expect.stringContaining("prints no currency")] }] });
    expect(waiting.files[0]!.problems[0]).not.toContain(NUMBER);
    applyIncomingWires({ notices: [notice({ date: "2035-03-05", amount: 900, account: null })] });
    const done = apply(s);
    expect(done.files[0]!.status).toBe("imported");
    expect(db.prepare(`SELECT account_id, currency FROM bank_account_numbers WHERE number LIKE '%55443322'`).all()).toEqual([{ account_id: done.account_id, currency: "usd" }]);
  });
});

describe("a statement credit that is a broker's wire", () => {
  const s = () => statement({ from: "2035-10-01", to: "2035-10-31", days: [["2035-10-08", [{ amount: 742.16, wire: ORDER }]]] });
  const req = { at: "2035-10-05T22:22:33Z", net: 742.16, gross: 752.16, due: "2035-10-08" };

  it("becomes the broker's transfer in place, with no mail of the wire itself", () => {
    const first = apply(s());
    const credit = rowsOf(accountId)[0]!;
    expect(credit.account_id).toBe(first.account_id);
    request(req);
    const rows = rowsOf(accountId);
    expect(rows).toEqual([expect.objectContaining({ id: credit.id, account_id: null, to_account_id: accountId, amount_minor: 74216, flow_kind: null })]);
    const fee = db.prepare(`SELECT flow_kind, amount_minor FROM movements WHERE account_id = ? AND flow_kind = 'cash_fee' AND occurred_on = '2035-10-08'`).all(rows[0]!.from_account_id);
    expect(fee).toEqual([{ flow_kind: "cash_fee", amount_minor: 1000 }]);
    expect(apply(s()).files[0]!.status).toBe("skipped_already_imported");
  });

  it("is one transfer whichever comes first, the notice or the statement", () => {
    request(req);
    applyIncomingWires({ notices: [notice({ date: "2035-10-08", amount: 742.16 })] });
    expect(apply(s()).files[0]).toMatchObject({ movements_imported: 0, movements_confirmed: 1 });
    applyIncomingWires({ notices: [notice({ date: "2035-10-09", amount: 5 })] });
    expect(rowsOf(accountId)).toHaveLength(1);
  });

  it("a notice that comes after the statement joins its booking, and leaves what the other order leaves", () => {
    const sent = (date: string): IncomingWireNotice => ({
      ...notice({ date, amount: 742.16 }),
      message_id: `<vitest-fs-sec-${date}@test>`,
      bank: "security",
      reported_by: "sending_bank",
      ordering: { name: "FINTUAL ADM. GENERAL DE FONDOS S. A.", account: "100000001", bank: "security" },
      reference: "OPS0000001",
    });
    const mails = [sent("2035-10-07"), notice({ date: "2035-10-08", amount: 742.16 })];
    const steps = [
      () => void request({ at: "2035-10-05T22:22:33Z", net: 742.16, gross: 752.16, due: "2035-10-08" }),
      () => void apply(s()),
      () => void applyIncomingWires({ notices: [mails[0]!] }),
      () => void applyIncomingWires({ notices: [mails[1]!] }),
    ];
    const orders = [[0, 1, 2, 3], [0, 1, 3, 2], [2, 3, 0, 1], [3, 1, 0, 2], [1, 2, 0, 3]];
    const ends = orders.map((order) => {
      db.exec("SAVEPOINT vitest_fs_order");
      for (const i of order) steps[i]!();
      const end = {
        rows: rowsOf(accountId).map((r) => [r.occurred_on, r.amount_minor, r.from_account_id != null]),
        fee: db.prepare(`SELECT m.occurred_on FROM incoming_wire_bookings b JOIN movements m ON m.id = b.fee_movement_id WHERE b.request_message_id = '<vitest-fs-request@test>'`).all(),
        posted: db.prepare(`SELECT p.posted_on FROM movement_bank_postings p WHERE p.account_id = ?`).all(accountId),
        links: db.prepare(`SELECT notice_message_id FROM incoming_wire_booking_notices WHERE notice_message_id LIKE '<vitest-fs-%' ORDER BY 1`).all(),
        booking: db.prepare(`SELECT value_date FROM incoming_wire_bookings WHERE request_message_id = '<vitest-fs-request@test>'`).all(),
      };
      // Neither is left for a later request of the same money.
      expect(applyIncomingWires({ notices: mails }).bookings.unmatched).toEqual([]);
      db.exec("ROLLBACK TO vitest_fs_order; RELEASE vitest_fs_order");
      return end;
    });
    expect(ends[0]!.booking).toEqual([{ value_date: "2035-10-07" }]);
    expect(ends[0]!.links).toHaveLength(2);
    for (const end of ends) expect(end).toEqual(ends[0]);
  });

  it("another order of the same amount is another wire: which one the broker sent is a person's to say", () => {
    applyIncomingWires({ notices: [notice({ date: "2035-10-08", amount: 742.16 })] });
    apply(statement({ from: "2035-10-01", to: "2035-10-31", days: [["2035-10-08", [{ amount: 742.16, wire: "200000000078" }]]] }));
    request(req);
    expect(rowsOf(accountId)).toEqual([expect.objectContaining({ account_id: accountId, flow_kind: "deposit" })]);
  });

  it("another amount is no proof: the request waits", () => {
    apply(s());
    request({ ...req, net: 742.15 });
    expect(rowsOf(accountId)[0]!.account_id).toBe(accountId);
  });
});

describe("a statement debit that paid a card", () => {
  const paid = (...debits: number[]) =>
    apply(statement({ from: "2035-10-01", to: "2035-10-31", opening: 2000, days: [["2035-10-09", debits.map((amount) => ({ amount: -amount, description: "Giro en Efectivo por Caja" }))]] }));
  const cardStatement = (o: { abono: number; to?: string; line?: string }) => {
    const id = Number(
      db
        .prepare(
          `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, period_from, period_to, currency, layout, abono_minor)
           VALUES (?, 'vitest-fs', ?, ?, '24/09/2035', ?, 'usd', 'international_usd', ?)`
        )
        .run(card, `vitest-fs-${o.abono}.pdf`, o.to ?? "26/10/2035", o.to ?? "26/10/2035", -Math.round(o.abono * 100)).lastInsertRowid
    );
    if (o.line) {
      db.prepare(
        `INSERT INTO cc_statement_lines (statement_id, transaction_date, merchant, amount_minor, currency, installment_flag, kind) VALUES (?, ?, 'ABONO DE DIVISAS', ?, 'usd', 0, 'card_payment')`
      ).run(id, o.line, -Math.round(o.abono * 100));
    }
  };
  const debits = () => rowsOf(accountId).filter((r) => r.occurred_on >= "2035-10-09" || r.from_account_id === accountId);

  it("by the card's own payment line: a transfer on the day the card credited it", () => {
    paid(321.09);
    cardStatement({ abono: 321.09, line: "10/10/2035" });
    expect(pairForeignCardPayments({ dryRun: true })).toEqual([expect.objectContaining({ card_account_id: card, proof: "payment", problem: null })]);
    expect(debits()[0]!.account_id).toBe(accountId);
    pairForeignCardPayments({ dryRun: false });
    expect(debits()).toEqual([expect.objectContaining({ from_account_id: accountId, to_account_id: card, flow_kind: "pago_tarjeta", amount_minor: 32109, occurred_on: "2035-10-10" })]);
    expect(pairForeignCardPayments({ dryRun: false })).toEqual([]);
  });

  it("by the total its statement says was paid, when it prints no line", () => {
    paid(321.09);
    cardStatement({ abono: 321.09 });
    expect(pairForeignCardPayments({ dryRun: false })).toEqual([expect.objectContaining({ proof: "statement_total", problem: null })]);
    expect(debits()[0]).toMatchObject({ to_account_id: card, occurred_on: "2035-10-09" });
  });

  it("leaves a cash withdrawal alone: another amount, or a statement that closed before it", () => {
    paid(321.09);
    cardStatement({ abono: 321.1 });
    cardStatement({ abono: 321.09, to: "08/10/2035" });
    expect(pairForeignCardPayments({ dryRun: false })).toEqual([]);
    expect(debits()[0]).toMatchObject({ account_id: accountId, flow_kind: "withdrawal" });
  });

  it("two debits of the payment's amount wait for a person", () => {
    paid(321.09, 321.09);
    cardStatement({ abono: 321.09 });
    expect(pairForeignCardPayments({ dryRun: false }).map((p) => p.problem)).toEqual([expect.stringContaining("2 debit(s)"), expect.stringContaining("2 debit(s)")]);
    expect(debits().every((r) => r.account_id === accountId)).toBe(true);
  });

  it("a payment entered by hand after the statement takes the debit's place", () => {
    paid(321.09);
    const listed = movementArrival(debits()[0]!.id);
    const made = recordManualCardPayment({ from_account_id: accountId, card_account_id: card, amount: 321.09, currency: "usd", paid_on: "2035-10-09" });
    expect(debits().map((r) => r.id)).toEqual([made.transfer_movement_id]);
    expect(movementArrival(made.transfer_movement_id)).toEqual(listed);
    expect(db.prepare(`SELECT movement_id FROM foreign_account_statement_rows WHERE posted_on = '2035-10-09'`).all()).toEqual([{ movement_id: made.transfer_movement_id }]);
  });
});

it("a transfer a person enters after the statement takes the line's place", () => {
  apply(statement({ from: "2035-03-01", to: "2035-03-31", days: [["2035-03-05", [{ amount: 500 }]]] }));
  const other = dollars("vitest_other_dollars", "cash_savings");
  const made = createMovementForAccount(accountId, { counterpart_account_id: other, counterpart_role: "from", amount: 500, currency: "usd", occurred_on: "2035-03-05" });
  expect(made).toMatchObject({ ok: true });
  expect(rowsOf(accountId)).toEqual([expect.objectContaining({ from_account_id: other, to_account_id: accountId })]);
});

it("the site's listing confirms a line the statement wrote", () => {
  apply(statement({ from: "2035-03-01", to: "2035-03-31", days: [["2035-03-05", [{ amount: 500 }]]] }));
  const read = (date: string) =>
    confirmForeignAccountMovements(accountId, "usd", [{ date, amount: 500, currency: "usd", description: "Vitest abono", document_no: "", branch: null, wire_reference: null } as never], `vitest-${date}`);
  expect(JSON.stringify(read("2035-03-05"))).toContain(`"movement_id":${rowsOf(accountId)[0]!.id}`);
  // The bank stated that line's day: a listing row of another day is other money.
  expect(JSON.stringify(read("2035-03-06"))).not.toContain(`"movement_id":${rowsOf(accountId)[0]!.id}`);
});

describe("a transfer between two accounts with statements", () => {
  const OTHER = "0055443399";
  let other = 0;
  const lines = () =>
    db.prepare(`SELECT s.account_id, r.movement_id FROM foreign_account_statement_rows r JOIN foreign_account_statements s ON s.id = r.statement_id ORDER BY s.account_id`).all();
  const sent = () => statement({ from: "2035-03-01", to: "2035-03-31", opening: 500, days: [["2035-03-05", [{ amount: -500 }]]] });
  const got = () => applyForeignBankStatements({ account: { issuer: "santander", number: OTHER }, statements: [statement({ from: "2035-03-01", to: "2035-03-31", days: [["2035-03-05", [{ amount: 500 }]]] })] });
  beforeEach(() => {
    other = dollars("vitest_second_statements", "checking_accounts");
    db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'santander', ?, 'usd')`).run(other, OTHER);
  });

  it("is one movement, a line of each one's statement", () => {
    hand({ amount: 500, day: "2035-02-01", kind: "deposit" });
    const made = createMovementForAccount(accountId, { counterpart_account_id: other, counterpart_role: "to", amount: 500, currency: "usd", occurred_on: "2035-03-05" });
    if (!made.ok) throw new Error("transfer refused");
    expect(apply(sent()).files[0]).toMatchObject({ status: "imported", movements_confirmed: 1 });
    expect(got().files[0]).toMatchObject({ status: "imported", movements_imported: 0, movements_confirmed: 1 });
    expect(rowsOf(other)).toHaveLength(1);
  });

  it("keeps both lines when a person pairs the two rows, and gives them back on undo", () => {
    apply(sent());
    got();
    const [out, into] = [rowsOf(accountId).find((r) => r.flow_kind === "withdrawal")!.id, rowsOf(other)[0]!.id];
    const { converted } = convertMirrorPairs([{ out_movement_id: out, in_movement_id: into }]);
    const id = converted[0]!.transfer_movement_id;
    expect(lines()).toEqual([{ account_id: accountId, movement_id: id }, { account_id: other, movement_id: id }]);
    const legs = undoMirrorConversion(id);
    expect(lines()).toEqual([{ account_id: accountId, movement_id: legs.restored_out_id }, { account_id: other, movement_id: legs.restored_in_id }]);
  });
});
